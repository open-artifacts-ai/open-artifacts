//! Per-instance Tab Manager ported from `apps/desktop/src/main/tab-manager.ts`.
//!
//! Enforces:
//! - Pinned non-closable Home tab (`tab_home`)
//! - <=5 visible artifact tabs + overflow tabs (`+N ▾`)
//! - Strict origin pinning & per-instance partition isolation (`persist:oa-<hash>`)
//! - Rate-limited `open_external` (5 opens per 10 seconds)
//! - Fail-closed navigation & popup guards (`decide_navigation`, `decide_window_open`)
//! - Sanitized load failure codes + Back/Forward history stacks + Quit Guard dirty checks

use std::collections::VecDeque;

use crate::origins::{
    DesktopZone, NavigationDecision, NavigationInput, NormalizeOriginOptions,
    WindowOpenDisposition, WindowOpenInput, content_origins_from_csp, decide_navigation,
    decide_window_open, normalize_instance_origin, partition_for_instance_origin,
};

pub const DEFAULT_MAX_VISIBLE_TABS: usize = 5;
pub const DEFAULT_MAX_EXTERNAL_OPENS: usize = 5;
pub const DEFAULT_EXTERNAL_OPEN_WINDOW_MS: u64 = 10_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TabLoadError {
    pub url: String,
    pub code: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopTab {
    pub id: String,
    pub url: String,
    pub title: String,
    pub zone: DesktopZone,
    pub pinned: bool,
    pub dirty: bool,
    pub partition: String,
    pub back_stack: Vec<String>,
    pub forward_stack: Vec<String>,
    pub load_error: Option<TabLoadError>,
    pub allowed_content_origins: Vec<String>,
}

impl DesktopTab {
    pub fn can_go_back(&self) -> bool {
        self.zone == DesktopZone::Server && self.load_error.is_none() && !self.back_stack.is_empty()
    }

    pub fn can_go_forward(&self) -> bool {
        self.zone == DesktopZone::Server
            && self.load_error.is_none()
            && !self.forward_stack.is_empty()
    }

    pub fn load_failed(&self) -> bool {
        self.load_error.is_some()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TabBarSnapshot {
    pub home_tab: DesktopTab,
    pub visible_tabs: Vec<DesktopTab>,
    pub overflow_tabs: Vec<DesktopTab>,
    pub active_tab_id: String,
    pub dirty_tab_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum QuitGuardDecision {
    Proceed,
    Prompt(Vec<DesktopTab>),
}

#[derive(Clone, Debug)]
pub struct InstanceTabManager {
    pub instance_origin: String,
    pub partition: String,
    pub allow_dev_http: bool,
    pub local_preview_origin: Option<String>,
    pub max_visible_tabs: usize,
    tabs: Vec<DesktopTab>,
    active_tab_id: String,
    next_seq: u64,
    external_open_timestamps: VecDeque<u64>,
    pub external_opens: Vec<String>,
}

impl InstanceTabManager {
    pub fn new(
        instance_origin: &str,
        allow_dev_http: bool,
        local_preview_origin: Option<String>,
    ) -> Result<Self, String> {
        let opts = NormalizeOriginOptions { allow_dev_http };
        let normalized = normalize_instance_origin(instance_origin, opts).map_err(|e| e.0)?;
        let partition = partition_for_instance_origin(&normalized, opts).map_err(|e| e.0)?;
        let home_url = format!("{normalized}/");
        let home = DesktopTab {
            id: "tab_home".into(),
            url: home_url,
            title: "Workspace".into(),
            zone: DesktopZone::Server,
            pinned: true,
            dirty: false,
            partition: partition.clone(),
            back_stack: Vec::new(),
            forward_stack: Vec::new(),
            load_error: None,
            allowed_content_origins: Vec::new(),
        };
        Ok(Self {
            instance_origin: normalized,
            partition,
            allow_dev_http,
            local_preview_origin,
            max_visible_tabs: DEFAULT_MAX_VISIBLE_TABS,
            tabs: vec![home],
            active_tab_id: "tab_home".into(),
            next_seq: 1,
            external_open_timestamps: VecDeque::new(),
            external_opens: Vec::new(),
        })
    }

    fn assert_allowed_server_url(&self, raw_url: &str) -> Result<String, String> {
        let opts = NormalizeOriginOptions {
            allow_dev_http: self.allow_dev_http,
        };
        let origin = normalize_instance_origin(raw_url, opts).map_err(|e| e.0)?;
        if origin != self.instance_origin {
            return Err(format!("Disallowed tab URL origin: {origin}"));
        }
        url::Url::parse(raw_url)
            .map(|u| u.as_str().to_owned())
            .map_err(|_| "Invalid tab URL".to_owned())
    }

    pub fn open_tab(&mut self, raw_url: &str, title: Option<&str>) -> Result<DesktopTab, String> {
        let url = self.assert_allowed_server_url(raw_url)?;
        let id = format!("tab_{}", self.next_seq);
        self.next_seq += 1;
        let tab = DesktopTab {
            id: id.clone(),
            url,
            title: title
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .unwrap_or("Artifact")
                .chars()
                .take(256)
                .collect(),
            zone: DesktopZone::Server,
            pinned: false,
            dirty: false,
            partition: self.partition.clone(),
            back_stack: Vec::new(),
            forward_stack: Vec::new(),
            load_error: None,
            allowed_content_origins: Vec::new(),
        };
        self.tabs.push(tab.clone());
        self.active_tab_id = id;
        Ok(tab)
    }

    pub fn open_local_preview(
        &mut self,
        raw_url: &str,
        title: Option<&str>,
    ) -> Result<DesktopTab, String> {
        let allowed = [self.instance_origin.clone()];
        let decision = decide_navigation(&NavigationInput {
            source_zone: DesktopZone::LocalPage,
            target_url: raw_url,
            allowed_instance_origins: &allowed,
            allowed_content_origins: &[],
            allow_dev_http: self.allow_dev_http,
            local_preview_origin: self.local_preview_origin.as_deref(),
            is_main_frame: true,
            is_redirect: false,
        });
        let NavigationDecision::Allow { url, .. } = decision else {
            return Err(format!("Disallowed local preview URL: {decision:?}"));
        };
        let id = format!("tab_local_{}", self.next_seq);
        self.next_seq += 1;
        let tab = DesktopTab {
            id: id.clone(),
            url,
            title: title.unwrap_or("Local Preview").to_owned(),
            zone: DesktopZone::LocalPage,
            pinned: false,
            dirty: false,
            partition: crate::origins::PARTITION_LOCAL_PAGES.to_owned(),
            back_stack: Vec::new(),
            forward_stack: Vec::new(),
            load_error: None,
            allowed_content_origins: Vec::new(),
        };
        self.tabs.push(tab.clone());
        self.active_tab_id = id;
        Ok(tab)
    }

    pub fn activate_tab(&mut self, tab_id: &str) -> bool {
        if self.tabs.iter().any(|t| t.id == tab_id) {
            self.active_tab_id = tab_id.to_owned();
            true
        } else {
            false
        }
    }

    pub fn close_tab(&mut self, tab_id: &str) -> bool {
        let Some(idx) = self.tabs.iter().position(|t| t.id == tab_id) else {
            return false;
        };
        if self.tabs[idx].pinned {
            return false;
        }
        self.tabs.remove(idx);
        if self.active_tab_id == tab_id {
            let fallback_idx = idx.saturating_sub(1);
            self.active_tab_id = self
                .tabs
                .get(fallback_idx)
                .map_or_else(|| "tab_home".into(), |t| t.id.clone());
        }
        true
    }

    pub fn mark_tab_dirty(&mut self, tab_id: &str, dirty: bool) {
        if let Some(tab) = self.tabs.iter_mut().find(|t| t.id == tab_id) {
            tab.dirty = dirty;
        }
    }

    pub fn set_tab_load_failure(&mut self, tab_id: &str, raw_code: Option<&str>) {
        if let Some(tab) = self.tabs.iter_mut().find(|t| t.id == tab_id) {
            tab.load_error = raw_code.map(|code| TabLoadError {
                url: tab.url.split(['?', '#']).next().unwrap_or("").to_owned(),
                code: sanitize_load_error_code(code),
            });
        }
    }

    pub fn navigate_tab(&mut self, tab_id: &str, raw_url: &str) -> Result<(), String> {
        let url = self.assert_allowed_server_url(raw_url)?;
        let Some(tab) = self.tabs.iter_mut().find(|t| t.id == tab_id) else {
            return Err(format!("Unknown tab: {tab_id}"));
        };
        if tab.url != url {
            tab.back_stack.push(tab.url.clone());
            tab.forward_stack.clear();
            tab.url = url;
        }
        tab.load_error = None;
        self.active_tab_id = tab.id.clone();
        Ok(())
    }

    pub fn navigate_history(&mut self, forward: bool) -> bool {
        let Some(tab) = self
            .tabs
            .iter_mut()
            .find(|t| t.id == self.active_tab_id && t.zone == DesktopZone::Server)
        else {
            return false;
        };
        if forward {
            let Some(next) = tab.forward_stack.pop() else {
                return false;
            };
            tab.back_stack.push(tab.url.clone());
            tab.url = next;
        } else {
            let Some(prev) = tab.back_stack.pop() else {
                return false;
            };
            tab.forward_stack.push(tab.url.clone());
            tab.url = prev;
        }
        true
    }

    /// Applies the server's `shellCsp` header for a committed workspace document so only
    /// its concrete sandboxed artifact origin (`*.open-artifacts.page`) is permitted in subframes.
    pub fn set_document_csp(&mut self, tab_id: &str, csp: &str) {
        let origins = content_origins_from_csp(
            csp,
            NormalizeOriginOptions {
                allow_dev_http: self.allow_dev_http,
            },
        );
        if let Some(tab) = self.tabs.iter_mut().find(|t| t.id == tab_id) {
            tab.allowed_content_origins = origins;
        }
    }

    /// Evaluates a navigation inside a tab's native OS webview against `decide_navigation`,
    /// enforcing rate limits on external browser opens.
    pub fn evaluate_tab_navigation(
        &mut self,
        tab_id: &str,
        target_url: &str,
        is_main_frame: bool,
        is_redirect: bool,
        now_ms: u64,
    ) -> NavigationDecision {
        let Some(tab) = self.tabs.iter().find(|t| t.id == tab_id) else {
            return NavigationDecision::Block {
                reason: "unknown_tab".into(),
            };
        };
        let allowed = [self.instance_origin.clone()];
        let decision = decide_navigation(&NavigationInput {
            source_zone: tab.zone,
            target_url,
            allowed_instance_origins: &allowed,
            allowed_content_origins: &tab.allowed_content_origins,
            allow_dev_http: self.allow_dev_http,
            local_preview_origin: self.local_preview_origin.as_deref(),
            is_main_frame,
            is_redirect,
        });
        if let NavigationDecision::OpenExternal { ref url, .. } = decision
            && !self.record_external_open(url, now_ms)
        {
            return NavigationDecision::Block {
                reason: "external_open_rate_limited".into(),
            };
        }
        decision
    }

    pub fn evaluate_tab_window_open(
        &mut self,
        target_url: &str,
        disposition: Option<WindowOpenDisposition>,
        now_ms: u64,
    ) -> NavigationDecision {
        let decision = decide_window_open(&WindowOpenInput {
            target_url,
            allow_dev_http: self.allow_dev_http,
            disposition,
        });
        if let NavigationDecision::OpenExternal { ref url, .. } = decision {
            let opts = NormalizeOriginOptions {
                allow_dev_http: self.allow_dev_http,
            };
            if normalize_instance_origin(url, opts).ok().as_deref()
                == Some(self.instance_origin.as_str())
            {
                let _ = self.open_tab(url, None);
                return NavigationDecision::Allow {
                    reason: "opened_in_workspace_tab".into(),
                    url: url.clone(),
                };
            }
            if !self.record_external_open(url, now_ms) {
                return NavigationDecision::Block {
                    reason: "external_open_rate_limited".into(),
                };
            }
        }
        decision
    }

    fn record_external_open(&mut self, url: &str, now_ms: u64) -> bool {
        let cutoff = now_ms.saturating_sub(DEFAULT_EXTERNAL_OPEN_WINDOW_MS);
        while let Some(&front) = self.external_open_timestamps.front() {
            if front <= cutoff {
                self.external_open_timestamps.pop_front();
            } else {
                break;
            }
        }
        if self.external_open_timestamps.len() >= DEFAULT_MAX_EXTERNAL_OPENS {
            return false;
        }
        self.external_open_timestamps.push_back(now_ms);
        self.external_opens.push(url.to_owned());
        true
    }

    pub fn active_tab(&self) -> &DesktopTab {
        self.tabs
            .iter()
            .find(|t| t.id == self.active_tab_id)
            .unwrap_or(&self.tabs[0])
    }

    pub fn tabs(&self) -> &[DesktopTab] {
        &self.tabs
    }

    pub fn snapshot(&self) -> TabBarSnapshot {
        let home_tab = self.tabs[0].clone();
        let unpinned: Vec<DesktopTab> = self.tabs.iter().filter(|t| !t.pinned).cloned().collect();
        let split = unpinned.len().min(self.max_visible_tabs);
        let visible_tabs = unpinned[..split].to_vec();
        let overflow_tabs = unpinned[split..].to_vec();
        let dirty_tab_ids = self
            .tabs
            .iter()
            .filter(|t| t.dirty)
            .map(|t| t.id.clone())
            .collect();
        TabBarSnapshot {
            home_tab,
            visible_tabs,
            overflow_tabs,
            active_tab_id: self.active_tab_id.clone(),
            dirty_tab_ids,
        }
    }

    pub fn request_quit(&self, only_tab_id: Option<&str>) -> QuitGuardDecision {
        let dirty: Vec<DesktopTab> = self
            .tabs
            .iter()
            .filter(|t| t.dirty && only_tab_id.is_none_or(|id| t.id == id))
            .cloned()
            .collect();
        if dirty.is_empty() {
            QuitGuardDecision::Proceed
        } else {
            QuitGuardDecision::Prompt(dirty)
        }
    }

    pub fn clear_all_dirty(&mut self) {
        for tab in &mut self.tabs {
            tab.dirty = false;
        }
    }

    pub fn saved_urls(&self) -> (Vec<String>, usize) {
        let urls: Vec<String> = self.tabs.iter().map(|t| t.url.clone()).collect();
        let active = self
            .tabs
            .iter()
            .position(|t| t.id == self.active_tab_id)
            .unwrap_or(0);
        (urls, active)
    }
}

fn sanitize_load_error_code(raw: &str) -> String {
    if raw == "RENDER_PROCESS_GONE" {
        return raw.to_owned();
    }
    let stripped = raw.strip_prefix("net::").unwrap_or(raw);
    let token: String = stripped
        .chars()
        .take_while(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == '_')
        .collect();
    if token.starts_with("ERR_") && token.len() > 4 {
        token
    } else {
        "ERR_FAILED".to_owned()
    }
}
