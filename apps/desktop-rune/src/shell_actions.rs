//! Actions behind update install, notifications, Find, New Tab and Reload.

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rune::Tx;

use crate::desktop::TrayMenuModel;
use crate::instances::InstanceConnectionStatus;
use crate::memory_bootstrap::{MemorySession, authorized_request};
use crate::notifications::{
    FEED_PATH, NotificationBackend, NotificationCenter, SystemNotifications, artifact_id,
    artifact_url, parse_feed,
};
use crate::state::{
    AppState, DeferredAction, DesktopScreen, QuitPromptKind, SECONDARY_WINDOW_KEY,
    UpdateBannerState, UpdateCheck,
};
use crate::update_install::{StagedArtifact, UpdateService};
use crate::updater::UpdaterError;

/// `desktop-feed.ts` polls every 30 s.
const FEED_INTERVAL: Duration = Duration::from_secs(30);
const FEED_TIMEOUT: Duration = Duration::from_secs(15);
/// How long quitting waits for a cancelled download to remove its partial file.
const CANCEL_WAIT: Duration = Duration::from_secs(1);
/// `find-bar.ts` refuses longer terms.
const MAX_QUERY_CHARS: usize = 200;

pub type FeedFetch = Arc<dyn Fn(&MemorySession, &str) -> (u16, Vec<u8>) + Send + Sync>;

pub struct UpdateRuntime {
    pub service: UpdateService,
    staged: Option<StagedArtifact>,
    cancel: Option<Arc<AtomicBool>>,
    done: Option<Receiver<()>>,
    /// A result from an older download is dropped.
    generation: u64,
}

impl Default for UpdateRuntime {
    fn default() -> Self {
        Self {
            service: UpdateService::production(),
            staged: None,
            cancel: None,
            done: None,
            generation: 0,
        }
    }
}

impl UpdateRuntime {
    fn cancel(&mut self) {
        self.generation += 1;
        if let Some(cancel) = self.cancel.take() {
            cancel.store(true, Ordering::Release);
        }
    }

    /// Cancels and waits a bounded time for the worker to clean up.
    fn stop(&mut self) {
        let running = self.cancel.is_some();
        self.cancel();
        if let Some(done) = self.done.take()
            && running
        {
            let _ = done.recv_timeout(CANCEL_WAIT);
        }
    }
}

/// Calls back every interval until dropped.
pub struct Ticker {
    _stop: SyncSender<()>,
}

impl Ticker {
    pub fn spawn(every: Duration, tick: impl Fn() + Send + 'static) -> Option<Self> {
        let (stop, stopped) = sync_channel::<()>(1);
        thread::Builder::new()
            .name("oa-desktop-feed".into())
            .spawn(move || {
                while stopped.recv_timeout(every) == Err(RecvTimeoutError::Timeout) {
                    tick();
                }
            })
            .ok()?;
        Some(Self { _stop: stop })
    }
}

pub struct NotificationRuntime {
    pub center: NotificationCenter,
    pub backend: Arc<dyn NotificationBackend>,
    pub fetch: FeedFetch,
    busy: HashSet<String>,
    ticker: Option<Ticker>,
}

impl Default for NotificationRuntime {
    fn default() -> Self {
        Self {
            center: NotificationCenter::default(),
            backend: Arc::new(SystemNotifications),
            fetch: Arc::new(|session, path| authorized_request(session, path, None, FEED_TIMEOUT)),
            busy: HashSet::new(),
            ticker: None,
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

impl AppState {
    /// Rebuilds the tray menu from the current workspaces and counts.
    pub fn refresh_tray(&self) {
        let Some(slot) = &self.tray else {
            return;
        };
        if let Some(tray) = slot.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            let model = TrayMenuModel::from_state(self);
            tray.set_menu(model.to_tray_items());
            tray.set_tooltip(model.tooltip);
        }
    }

    /// Stops every background worker before the app exits.
    pub fn stop_background(&mut self) {
        self.memory.cancel_scan();
        self.folder_sync.cancel_all_uploads();
        self.folder_watcher = None;
        self.folder_poller = None;
        self.feed.ticker = None;
        self.updates.stop();
    }

    pub(crate) fn set_update_check(&mut self, check: UpdateCheck) {
        self.update_state = match &check {
            UpdateCheck::Downloading { version, percent } => UpdateBannerState::Downloading {
                version: version.clone(),
                percent: *percent,
            },
            UpdateCheck::Verifying { version } => UpdateBannerState::Downloading {
                version: version.clone(),
                percent: 100,
            },
            UpdateCheck::Ready { version } | UpdateCheck::InstallFailed { version } => {
                UpdateBannerState::Ready {
                    version: version.clone(),
                }
            }
            _ => UpdateBannerState::Idle,
        };
        self.update_check = check;
    }

    /// Downloads and verifies the offered release off the UI thread.
    pub fn download_update(&mut self) {
        let version = match &self.update_check {
            UpdateCheck::Available { version } | UpdateCheck::DownloadFailed { version } => {
                version.clone()
            }
            _ => return,
        };
        self.updates.cancel();
        self.updates.staged = None;
        let generation = self.updates.generation;
        let cancel = Arc::new(AtomicBool::new(false));
        let service = self.updates.service.clone();
        self.set_update_check(UpdateCheck::Downloading {
            version: version.clone(),
            percent: 0,
        });
        let Some(handle) = self.app_handle.clone() else {
            let result = service.download(&cancel, |_| {}, || {});
            self.finish_download(generation, &version, result);
            return;
        };
        self.updates.cancel = Some(Arc::clone(&cancel));
        let (done, finished) = sync_channel(1);
        self.updates.done = Some(finished);
        let spawned = rune::task::spawn("oa-update-download", move || {
            let progress = handle.clone();
            let verifying = handle.clone();
            let (v1, v2) = (version.clone(), version.clone());
            let result = service.download(
                &cancel,
                move |percent| {
                    let version = v1.clone();
                    progress.update(move |s: &mut AppState, _| {
                        s.update_progress(
                            generation,
                            UpdateCheck::Downloading { version, percent },
                        );
                    });
                },
                move || {
                    verifying.update(move |s: &mut AppState, _| {
                        s.update_progress(generation, UpdateCheck::Verifying { version: v2 });
                    });
                },
            );
            let _ = done.send(());
            handle.update(move |s: &mut AppState, _| {
                s.finish_download(generation, &version, result);
            });
        });
        if spawned.is_err() {
            self.updates.cancel = None;
            self.update_progress(
                generation,
                UpdateCheck::DownloadFailed {
                    version: self.update_version().unwrap_or_default(),
                },
            );
        }
    }

    fn update_version(&self) -> Option<String> {
        match &self.update_check {
            UpdateCheck::Available { version }
            | UpdateCheck::Downloading { version, .. }
            | UpdateCheck::Verifying { version }
            | UpdateCheck::Ready { version }
            | UpdateCheck::DownloadFailed { version }
            | UpdateCheck::InstallFailed { version } => Some(version.clone()),
            _ => None,
        }
    }

    fn update_progress(&mut self, generation: u64, check: UpdateCheck) {
        if generation == self.updates.generation {
            self.set_update_check(check);
        }
    }

    fn finish_download(
        &mut self,
        generation: u64,
        version: &str,
        result: Result<StagedArtifact, UpdaterError>,
    ) {
        if generation != self.updates.generation {
            return;
        }
        self.updates.cancel = None;
        match result {
            Ok(staged) => {
                let version = staged.version.clone();
                self.updates.staged = Some(staged);
                self.set_update_check(UpdateCheck::Ready { version });
            }
            Err(_) => self.set_update_check(UpdateCheck::DownloadFailed {
                version: version.to_owned(),
            }),
        }
    }

    pub fn cancel_update(&mut self) {
        let (UpdateCheck::Downloading { version, .. } | UpdateCheck::Verifying { version }) =
            &self.update_check
        else {
            return;
        };
        let version = version.clone();
        self.updates.cancel();
        self.set_update_check(UpdateCheck::Available { version });
    }

    /// `Restart to update`: the same guard as quitting, then the platform handoff.
    pub fn restart_to_install(&mut self, tx: &mut Tx) {
        if !matches!(
            self.update_check,
            UpdateCheck::Ready { .. } | UpdateCheck::InstallFailed { .. }
        ) || self.defer_until_scanned(DeferredAction::InstallUpdate)
        {
            return;
        }
        self.finish_install(tx);
    }

    pub(crate) fn finish_install(&mut self, tx: &mut Tx) {
        let dirty = self.all_dirty_tabs();
        if !dirty.is_empty() || self.pending_folder_changes() > 0 {
            self.dismiss_all_overlays();
            self.quit_prompt = Some((QuitPromptKind::InstallUpdate, dirty));
            return;
        }
        self.launch_installer(tx);
    }

    /// Hands the verified download to the platform and quits.
    pub(crate) fn launch_installer(&mut self, tx: &mut Tx) {
        let Some(staged) = self.updates.staged.clone() else {
            return;
        };
        let version = staged.version.clone();
        match self.updates.service.installer.install(&staged) {
            Ok(()) => {
                self.stop_background();
                self.quit_cleared = true;
                tx.quit();
            }
            // A file that no longer verifies has to be downloaded again.
            Err(_) if crate::update_install::verify_staged(&staged).is_err() => {
                self.updates.staged = None;
                self.set_update_check(UpdateCheck::DownloadFailed { version });
            }
            Err(_) => self.set_update_check(UpdateCheck::InstallFailed { version }),
        }
    }

    /// Polls the feeds now and then every 30 s.
    pub fn start_desktop_feed(&mut self) {
        let Some(handle) = self.app_handle.clone() else {
            return;
        };
        self.feed.ticker = Ticker::spawn(FEED_INTERVAL, move || {
            handle.update(|s: &mut AppState, _| s.poll_desktop_feeds());
        });
        self.poll_desktop_feeds();
    }

    pub fn poll_desktop_feeds(&mut self) {
        let connected: Vec<(String, String)> = self
            .registry
            .instances
            .iter()
            .filter(|i| i.status == InstanceConnectionStatus::Connected)
            .map(|i| (i.instance_id.clone(), i.origin.clone()))
            .collect();
        for (instance_id, origin) in connected {
            if self.feed.busy.contains(&instance_id) {
                continue;
            }
            let Ok(Some(token)) = self.credentials.read_session_token(&instance_id) else {
                self.feed.center.forget(&instance_id);
                continue;
            };
            let session = MemorySession { origin, token };
            let mut path = FEED_PATH.to_owned();
            if let Some(cursor) = self.feed.center.cursor(&instance_id) {
                let since: String =
                    url::form_urlencoded::byte_serialize(cursor.as_bytes()).collect();
                path = format!("{FEED_PATH}?since={since}");
            }
            let fetch = Arc::clone(&self.feed.fetch);
            let Some(handle) = self.app_handle.clone() else {
                let (status, body) = fetch(&session, &path);
                self.apply_desktop_feed(&instance_id, status, &body, now_ms(), false);
                continue;
            };
            self.feed.busy.insert(instance_id.clone());
            let id = instance_id.clone();
            let spawned = rune::task::spawn("oa-desktop-feed-read", move || {
                let (status, body) = fetch(&session, &path);
                handle.update(move |s: &mut AppState, _| {
                    s.feed.busy.remove(&id);
                    let focused = rune_notify::app_focused();
                    s.apply_desktop_feed(&id, status, &body, now_ms(), focused);
                });
            });
            if spawned.is_err() {
                self.feed.busy.remove(&instance_id);
            }
        }
    }

    pub fn apply_desktop_feed(
        &mut self,
        instance_id: &str,
        status: u16,
        body: &[u8],
        now_ms: u64,
        app_focused: bool,
    ) {
        let Some(origin) = self
            .registry
            .get_by_id(instance_id)
            .map(|i| i.origin.clone())
        else {
            self.feed.center.forget(instance_id);
            return;
        };
        if status == 404 {
            self.feed.center.forget(instance_id);
        } else if (200..300).contains(&status)
            && let Some(feed) = parse_feed(body)
        {
            let looking = app_focused
                && self.screen == DesktopScreen::Workspace
                && self.registry.active_instance_id.as_deref() == Some(instance_id);
            if let Some(alert) = self
                .feed
                .center
                .apply(instance_id, &origin, feed, now_ms, looking)
            {
                self.feed.backend.post(&alert);
            }
        } else {
            return;
        }
        self.pending_decisions = self.feed.center.pending_asks();
        self.refresh_tray();
    }

    /// Drops a workspace's feed state, so its counts leave the tray.
    pub(crate) fn forget_feed(&mut self, instance_id: &str) {
        self.feed.center.forget(instance_id);
        self.pending_decisions = self.feed.center.pending_asks();
        self.refresh_tray();
    }

    /// A clicked notification: that workspace, that artifact. Refuses any other address.
    pub fn open_notification(&mut self, instance_id: &str, url: &str) -> bool {
        let Some(origin) = self
            .registry
            .get_by_id(instance_id)
            .map(|i| i.origin.clone())
        else {
            return false;
        };
        let Some(url) = artifact_id(url).and_then(|id| artifact_url(&origin, &id, url)) else {
            return false;
        };
        self.dismiss_all_overlays();
        self.switch_instance(instance_id);
        let Some(tm) = self.tab_managers.get_mut(instance_id) else {
            return false;
        };
        let open = tm
            .tabs()
            .iter()
            .find(|t| t.url == url)
            .map(|t| t.id.clone());
        match open {
            Some(id) => {
                tm.activate_tab(&id);
            }
            None => {
                if tm.open_tab(&url, None).is_err() {
                    return false;
                }
            }
        }
        self.screen = DesktopScreen::Workspace;
        self.sync_active_webview(None);
        true
    }

    /// `New Tab`: the workspace home.
    pub fn new_tab(&mut self, window_key: Option<&str>) {
        let Some(origin) = self.window_instance(window_key).map(|i| i.origin.clone()) else {
            return;
        };
        self.dismiss_all_overlays();
        self.screen = DesktopScreen::Workspace;
        if let Some(tm) = self.tabs_for_window_mut(window_key) {
            let _ = tm.open_tab(&format!("{origin}/"), Some("Workspace"));
        }
        self.sync_active_webview(window_key);
    }

    pub fn reload_tab(&mut self, window_key: Option<&str>) {
        if self.screen != DesktopScreen::Workspace {
            return;
        }
        let host = if Self::is_secondary_window(window_key) {
            &mut self.secondary_webview_host
        } else {
            &mut self.webview_host
        };
        let _ = host.backend_mut().evaluate_script("location.reload()");
    }

    fn find_query_term(&self) -> String {
        self.find_query
            .text
            .trim()
            .chars()
            .take(MAX_QUERY_CHARS)
            .collect()
    }

    fn find_step(&mut self, forward: bool) {
        let query = self.find_query_term();
        let host = if self.find_window.as_deref() == Some(SECONDARY_WINDOW_KEY) {
            &mut self.secondary_webview_host
        } else {
            &mut self.webview_host
        };
        let backend = host.backend_mut();
        let result = if query.is_empty() {
            backend.clear_find();
            Default::default()
        } else {
            backend.find_in_page(&query, forward)
        };
        self.find_counted = !query.is_empty() && backend.counts_matches();
        self.find_active_match = result.active_match;
        self.find_total_matches = result.total_matches;
    }

    /// The term changed: a new search.
    pub fn recompute_find_matches(&mut self) {
        self.find_step(true);
    }

    pub fn find_next(&mut self) {
        self.find_step(true);
    }

    pub fn find_prev(&mut self) {
        self.find_step(false);
    }

    /// Closes Find and removes the highlight; the term stays for the next open.
    pub fn close_find(&mut self) {
        if !std::mem::take(&mut self.find_open) {
            return;
        }
        let term = std::mem::take(&mut self.find_query);
        self.find_step(true);
        self.find_query = term;
    }

    /// Empties the term and removes the highlight.
    pub fn clear_find(&mut self) {
        self.find_query.clear();
        self.find_step(true);
    }
}
