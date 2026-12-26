//! `AppState` actions for synced folders, the presenter window and page-requested links.

use std::path::Path;

use rune::{FileDialogOptions, FileDialogResult, Tx};

use crate::credentials::SessionSecret;
use crate::folder_poller::Reach;
use crate::folder_sync::{FOLDER_UNAVAILABLE, FolderSyncEngine, SyncState, UPLOAD_UNAVAILABLE};
use crate::instances::{InstanceConnectionStatus, now_millis};
use crate::state::{
    AppState, DeferredAction, DesktopScreen, QuitPromptKind, SettingsSection, SyncedFolderInfo,
};
use crate::sync_transport::{FolderDone, FolderJob};
use crate::webview::{PartitionStorageSpec, PresenterWindowSpec, https_url};
use crate::webview_platform::WebViewAttachConfig;

/// What the workspace page listens for to start presenting (`page-commands.ts`).
pub const OPEN_PRESENTER_JS: &str = "window.__oaDesktopHost&&window.__oaDesktopHost.command('presenter');\
    window.dispatchEvent(new Event(\"oa-open-presenter\",{cancelable:true}));";
const MAX_EXTERNAL_OPENS: usize = 5;
const EXTERNAL_OPEN_WINDOW_MS: u64 = 10_000;

impl AppState {
    /// Makes `engine` the source of truth for the folder list and scans it.
    pub fn load_synced_folders(&mut self, mut engine: FolderSyncEngine) {
        engine.defer_scans = self.folder_worker.is_some();
        self.folder_error = engine.load_error().map(str::to_owned);
        self.folder_sync = engine;
        self.folders.clear();
        self.rescan_folders();
    }

    /// Hands every scan to the worker, or runs them here when there is none.
    pub fn rescan_folders(&mut self) {
        if self.folder_worker.is_some() {
            let ids: Vec<String> = self
                .folder_sync
                .records()
                .map(|r| r.folder_id.clone())
                .collect();
            for id in ids {
                self.queue_scan(&id);
            }
        } else {
            self.folder_sync.rescan_all();
        }
        self.refresh_folder_views();
    }

    fn rescan_folder(&mut self, folder_id: &str) {
        if self.folder_worker.is_some() {
            self.queue_scan(folder_id);
        } else {
            self.folder_sync.rescan(folder_id);
        }
        self.refresh_folder_views();
    }

    fn queue_scan(&mut self, folder_id: &str) {
        if let Some(job) = self.folder_sync.begin_scan(folder_id) {
            self.run_folder_job(FolderJob::Scan(job), None);
        }
    }

    fn run_folder_job(&mut self, job: FolderJob, tx: Option<&mut Tx>) {
        let job = match &self.folder_worker {
            Some(worker) => match worker.submit(job) {
                Ok(()) => return,
                Err(job) => job,
            },
            None => job,
        };
        let done = match job {
            FolderJob::Scan(job) => FolderDone::Scan(job.run()),
            FolderJob::Sync(job) => {
                FolderDone::Sync(Box::new(job.run(self.folder_uploader.as_ref())))
            }
        };
        self.apply_folder_done(done, tx);
    }

    /// Applies a finished job, then runs the guard that was waiting on the scans.
    pub fn apply_folder_done(&mut self, done: FolderDone, tx: Option<&mut Tx>) {
        match done {
            FolderDone::Scan(done) => {
                let id = done.folder_id.clone();
                if self.folder_sync.apply_scan(done) {
                    self.queue_scan(&id);
                }
            }
            FolderDone::Sync(done) => {
                let id = done.folder_id.clone();
                let reach = done.reach();
                let quiet = self.folder_sync.is_quiet(&id);
                // A failed poll shows on its folder only, not as a banner every interval.
                if let Err(error) = self.folder_sync.finish_sync(*done, now_millis())
                    && !quiet
                {
                    self.folder_error = Some(error);
                }
                // Never cut a backoff short for an instance that did not answer.
                let again = self.folder_sync.take_again(&id) && reach != Reach::Unreachable;
                if let Some(poller) = &self.folder_poller {
                    poller.finished(&id, reach);
                    if again {
                        poller.nudge(&id);
                    }
                }
            }
        }
        self.refresh_folder_views();
        if self.folder_sync.scans_outstanding() {
            return;
        }
        match self.after_scan.take() {
            Some(DeferredAction::Quit) => {
                if let Some(tx) = tx {
                    crate::desktop::finish_quit(self, tx);
                }
            }
            Some(DeferredAction::SignOut(id)) => {
                self.sign_out_scanned(&id);
            }
            Some(DeferredAction::Remove(id)) => {
                self.remove_scanned(&id);
            }
            Some(DeferredAction::InstallUpdate) => {
                if let Some(tx) = tx {
                    self.finish_install(tx);
                }
            }
            None => {}
        }
    }

    /// Scans before a guard that counts pending edits. True means `action` now waits for the
    /// worker. Asking for the same thing again stops waiting and uses the last known counts.
    pub fn defer_until_scanned(&mut self, action: DeferredAction) -> bool {
        if self.folder_worker.is_none() {
            self.rescan_folders();
            return false;
        }
        if self.after_scan.as_ref() == Some(&action) {
            self.after_scan = None;
            return false;
        }
        self.after_scan = None;
        self.rescan_folders();
        if !self.folder_sync.scans_outstanding() {
            return false;
        }
        self.after_scan = Some(action);
        true
    }

    /// Mirrors engine records into the view list. Folders of unknown instances stay on disk
    /// but are not listed.
    pub(crate) fn refresh_folder_views(&mut self) {
        let views: Vec<SyncedFolderInfo> = self
            .folder_sync
            .records()
            .filter_map(|record| {
                let inst = self
                    .registry
                    .instances
                    .iter()
                    .find(|i| i.origin == record.instance_origin)?;
                let status = self.folder_sync.status(&record.folder_id)?;
                Some(SyncedFolderInfo {
                    folder_id: record.folder_id.clone(),
                    instance_id: inst.instance_id.clone(),
                    instance_host: inst.host(),
                    display_name: record.display_name.clone(),
                    root_path: record.root_path.display().to_string(),
                    file_count: status.file_count,
                    pending_changes: status.pending_changes,
                    paused: status.state == SyncState::Paused,
                    error: match status.state {
                        SyncState::Error(ref error) => Some(error.clone()),
                        _ => None,
                    },
                    conflict_count: status.conflict_count,
                    last_synced_at: status.last_synced_at,
                    syncing: status.state == SyncState::Syncing,
                    offline: status.state == SyncState::Offline,
                })
            })
            .collect();
        for view in views {
            match self
                .folders
                .iter_mut()
                .find(|f| f.folder_id == view.folder_id)
            {
                Some(existing) => *existing = view,
                None => self.folders.push(view),
            }
        }
        self.watch_folders();
        self.push_sidebar_state();
    }

    /// The folders to watch: listed and not paused.
    pub fn watched_folders(&self) -> Vec<(String, std::path::PathBuf)> {
        self.folder_sync
            .records()
            .filter(|r| !r.paused)
            .filter(|r| self.folders.iter().any(|f| f.folder_id == r.folder_id))
            .map(|r| (r.folder_id.clone(), r.root_path.clone()))
            .collect()
    }

    pub(crate) fn watch_folders(&self) {
        if let Some(watcher) = &self.folder_watcher {
            watcher.watch(self.watched_folders());
        }
        if let Some(poller) = &self.folder_poller {
            let mut watched = self.watched_folders();
            watched.retain(|(id, _)| self.signed_in(id));
            poller.set(
                self.folder_sync
                    .records()
                    .filter(|r| watched.iter().any(|(id, _)| *id == r.folder_id))
                    .map(|r| (r.folder_id.clone(), r.instance_origin.clone()))
                    .collect(),
            );
        }
    }

    /// The watcher saw a change under a folder's root.
    pub fn folder_changed_on_disk(&mut self, folder_id: &str) {
        if self.watched_folders().iter().any(|(id, _)| id == folder_id) {
            self.rescan_folder(folder_id);
            self.sync_soon(folder_id);
        }
    }

    /// Syncs a folder at once, and again after a sync that is already running.
    fn sync_soon(&mut self, folder_id: &str) {
        self.folder_sync.sync_again_after(folder_id);
        if let Some(poller) = &self.folder_poller {
            poller.nudge(folder_id);
        }
    }

    pub fn pending_folder_changes(&self) -> usize {
        self.folders.iter().map(|f| f.pending_changes).sum()
    }

    pub fn set_folder_paused(&mut self, folder_id: &str, paused: bool) {
        self.folder_error = None;
        if self.folder_sync.contains(folder_id)
            && let Err(error) = self.folder_sync.set_paused(folder_id, paused)
        {
            self.folder_error = Some(error);
            return;
        }
        if let Some(folder) = self.folders.iter_mut().find(|f| f.folder_id == folder_id) {
            folder.paused = paused;
        }
        self.rescan_folder(folder_id);
    }

    pub(crate) fn set_instance_folders_paused(&mut self, instance_id: &str, paused: bool) {
        let ids: Vec<String> = self
            .folders
            .iter()
            .filter(|f| f.instance_id == instance_id)
            .map(|f| f.folder_id.clone())
            .collect();
        for id in ids {
            self.set_folder_paused(&id, paused);
        }
    }

    fn signed_in(&self, folder_id: &str) -> bool {
        self.folders.iter().any(|f| {
            f.folder_id == folder_id
                && self
                    .registry
                    .get_by_id(&f.instance_id)
                    .is_some_and(|i| i.status == InstanceConnectionStatus::Connected)
        })
    }

    fn folder_token(&self, folder_id: &str) -> Option<SessionSecret> {
        let folder = self.folders.iter().find(|f| f.folder_id == folder_id)?;
        self.credentials
            .read_session_token(&folder.instance_id)
            .ok()
            .flatten()
    }

    /// The background poll came due: pull, then push what is pending.
    pub fn poll_folder(&mut self, folder_id: &str) {
        // Never on the UI thread.
        if self.folder_worker.is_none()
            || !self.signed_in(folder_id)
            || !self.watched_folders().iter().any(|(id, _)| id == folder_id)
        {
            return;
        }
        let token = self.folder_token(folder_id);
        // Refused while a sync is running: one at a time.
        if let Ok(job) = self.folder_sync.begin_background_sync(folder_id, token) {
            self.refresh_folder_views();
            self.run_folder_job(FolderJob::Sync(Box::new(job)), None);
        }
    }

    pub fn sync_folder_now(&mut self, folder_id: &str) {
        self.folder_error = None;
        if !self.signed_in(folder_id) {
            self.folder_error = Some("Sign in to this instance to upload edits".into());
            return;
        }
        if let Some(poller) = &self.folder_poller {
            poller.reset(folder_id);
        }
        if self.folder_sync.promote(folder_id) {
            self.refresh_folder_views();
            return;
        }
        let token = self.folder_token(folder_id);
        match self.folder_sync.begin_sync(folder_id, token) {
            Ok(job) => {
                self.refresh_folder_views();
                self.run_folder_job(FolderJob::Sync(Box::new(job)), None);
            }
            Err(error) => self.folder_error = Some(error),
        }
    }

    /// Tries every folder with pending edits; if any remain, shows where they are.
    pub fn sync_all_folders(&mut self) {
        let ids: Vec<String> = self
            .folders
            .iter()
            .filter(|f| f.pending_changes > 0 && !f.paused)
            .map(|f| f.folder_id.clone())
            .collect();
        for id in ids {
            self.sync_folder_now(&id);
        }
        if self.pending_folder_changes() > 0 {
            self.screen = DesktopScreen::Settings;
            self.settings_section = SettingsSection::SyncedFolders;
            self.status_line = "Some folder changes are still pending".into();
        }
    }

    /// Stops syncing a folder. The dialog has already confirmed it; files are never touched.
    pub fn remove_folder(&mut self, folder_id: &str) {
        self.folder_error = None;
        self.folder_stop_confirm = None;
        if self.folder_sync.contains(folder_id)
            && let Err(error) = self.folder_sync.remove(folder_id)
        {
            self.folder_error = Some(error);
            return;
        }
        self.folders.retain(|f| f.folder_id != folder_id);
        self.watch_folders();
        self.push_sidebar_state();
    }

    pub fn locate_folder(&mut self, folder_id: &str, tx: &mut Tx) {
        let id = folder_id.to_owned();
        tx.open_folder(
            FileDialogOptions::default(),
            move |s: &mut AppState, picked: FileDialogResult, _| {
                if let Ok(Some(path)) = picked {
                    s.folder_error = s.folder_sync.relocate(&id, &path).err();
                    if s.folder_error.is_none() {
                        s.rescan_folder(&id);
                        s.sync_soon(&id);
                    }
                }
            },
        );
    }

    /// Demo data for the `synced-folders-*` snapshot scenes.
    pub(crate) fn apply_folder_scene(&mut self, scene: &str) {
        self.theme_override = Some(scene.ends_with("-dark"));
        self.dismiss_all_overlays();
        self.screen = DesktopScreen::Settings;
        self.settings_section = SettingsSection::SyncedFolders;
        let Some(mut base) = self.folders.first().cloned() else {
            return;
        };
        base.display_name = "Architecture Specs".into();
        let mut notes = base.clone();
        notes.folder_id = "fld_notes".into();
        notes.display_name = "Research Notes".into();
        notes.root_path = "~/Documents/OpenArtifacts/Notes".into();
        notes.pending_changes = 2;
        notes.conflict_count = 1;
        let mut decks = base.clone();
        decks.folder_id = "fld_decks".into();
        decks.display_name = "Decks".into();
        decks.root_path = "~/Documents/OpenArtifacts/Decks".into();
        decks.paused = true;
        self.folders = vec![base.clone(), notes.clone(), decks];
        let variant = scene
            .trim_start_matches("synced-folders-")
            .trim_end_matches("-light")
            .trim_end_matches("-dark");
        match variant {
            "details" => self.folder_details = Some(notes.folder_id),
            "empty" => self.folders.clear(),
            "moved" => {
                self.folders[0].error = Some(FOLDER_UNAVAILABLE.into());
                self.folder_details = Some(base.folder_id);
            }
            "stop" => {
                self.folder_details = Some(notes.folder_id.clone());
                self.folder_stop_confirm = Some(notes.folder_id);
            }
            "message" => {
                self.folder_error = Some(UPLOAD_UNAVAILABLE.into());
                self.folder_details = Some(notes.folder_id);
            }
            "quit" => {
                self.screen = DesktopScreen::Workspace;
                self.quit_prompt = Some((QuitPromptKind::QuitApp, self.all_dirty_tabs()));
            }
            _ => {}
        }
    }

    /// Registers a folder for the active, signed-in instance.
    pub fn add_synced_folder(&mut self, root: &Path) {
        self.folder_error = None;
        let Some(inst) = self
            .active_instance()
            .filter(|i| i.status == InstanceConnectionStatus::Connected)
        else {
            self.folder_error = Some("Sign in to an instance before adding a folder".into());
            return;
        };
        let origin = inst.origin.clone();
        let name = root
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("Folder")
            .to_owned();
        self.folder_sync.defer_scans = self.folder_worker.is_some();
        match self.folder_sync.add_folder(root, &origin, &name) {
            Ok(id) if self.folder_sync.defer_scans => {
                self.queue_scan(&id);
                self.refresh_folder_views();
            }
            Ok(_) => self.refresh_folder_views(),
            Err(error) => self.folder_error = Some(error),
        }
    }

    pub fn pick_synced_folder(&mut self, tx: &mut Tx) {
        let origin = self.active_instance().map(|i| i.origin.clone());
        tx.open_folder(
            FileDialogOptions::default(),
            move |s: &mut AppState, picked: FileDialogResult, _| match picked {
                // The dialog outlives instance switches; never bind to a different one.
                Ok(Some(path)) if s.active_instance().map(|i| i.origin.clone()) == origin => {
                    s.add_synced_folder(&path);
                }
                Ok(_) => {}
                Err(_) => s.folder_error = Some("Unable to add folder".into()),
            },
        );
    }

    /// The `presenter` menu command. Held until the workspace document reports ready.
    pub fn request_presenter(&mut self) {
        if self.screen != DesktopScreen::Workspace {
            return;
        }
        self.presenter_queued = true;
        self.flush_presenter_command();
    }

    pub fn mark_workspace_ready(&mut self) {
        self.workspace_ready = true;
        self.push_sidebar_state();
        self.flush_presenter_command();
    }

    fn flush_presenter_command(&mut self) {
        if !self.workspace_ready || !self.presenter_queued {
            return;
        }
        // Leaving the workspace abandons the command; it must not fire later.
        if self.screen != DesktopScreen::Workspace
            || self
                .webview_host
                .backend_mut()
                .evaluate_script(OPEN_PRESENTER_JS)
                .is_ok()
        {
            self.presenter_queued = false;
        }
    }

    /// Tells the workspace page about the synced folders of its instance.
    pub(crate) fn push_sidebar_state(&mut self) {
        if !self.workspace_ready {
            return;
        }
        let Some(instance_id) = self.registry.active_instance_id.clone() else {
            return;
        };
        let folders: Vec<serde_json::Value> = self
            .folders
            .iter()
            .filter(|f| f.instance_id == instance_id)
            .map(|f| {
                let status = if f.paused {
                    "paused"
                } else if f.syncing {
                    "syncing"
                } else if f.offline {
                    "offline"
                } else if f.error.is_some() {
                    "error"
                } else if f.pending_changes > 0 {
                    "syncing"
                } else {
                    "synced"
                };
                // A multi-file page has several files and one id.
                let ids: std::collections::BTreeSet<&str> = self
                    .folder_sync
                    .records()
                    .filter(|r| r.folder_id == f.folder_id)
                    .flat_map(|r| r.remote_files.values().map(|p| p.artifact_id.as_str()))
                    .collect();
                serde_json::json!({
                    "id": f.folder_id, "name": f.display_name, "status": status,
                    "syncedCount": ids.len(), "syncedArtifactIds": ids,
                })
            })
            .collect();
        let state = serde_json::json!({
            "folders": folders, "liveAgentCount": 0, "connectedAppCount": 0,
        });
        let _ = self.webview_host.backend_mut().evaluate_script(&format!(
            "window.__oaDesktopHost&&window.__oaDesktopHost.sidebar({state});"
        ));
    }

    /// Answers the page's `openPresenter` promise.
    pub(crate) fn answer_presenter(&mut self, ok: bool) {
        let _ = self.webview_host.backend_mut().evaluate_script(&format!(
            "window.__oaDesktopHost&&window.__oaDesktopHost.presenter({ok});"
        ));
    }

    /// A message from the workspace webview. A refused presenter request is still answered,
    /// so the page's promise settles.
    pub fn handle_bridge_message(
        &mut self,
        raw_json: &str,
        sender_url: &str,
        sender_is_main_frame: bool,
        tx: Option<&mut Tx>,
    ) -> Result<(), String> {
        let request = self.webview_host.dispatch_bridge_message(
            &mut self.webview,
            raw_json,
            sender_url,
            sender_is_main_frame,
        );
        match request {
            Ok(request) => self.apply_workspace_bridge_request(request, tx).map(drop),
            Err(error) => {
                let action = serde_json::from_str::<serde_json::Value>(raw_json)
                    .ok()
                    .and_then(|v| v["action"].as_str().map(str::to_owned));
                if sender_is_main_frame
                    && matches!(action.as_deref(), Some("presenter" | "open-presenter"))
                {
                    self.answer_presenter(false);
                }
                Err(error)
            }
        }
    }

    /// Close Tab: in the presenter window it closes the presenter, never a workspace tab.
    pub fn close_in_window(&mut self, window_key: Option<&str>) {
        if window_key == Some(PresenterWindowSpec::KEY) {
            self.close_presenter();
            self.presenter_closed_by_user();
        } else if let Some(id) = self
            .tabs_for_window(window_key)
            .map(|tm| tm.active_tab().id.clone())
        {
            self.close_tab(window_key, &id);
        }
    }

    /// Validates the page's presenter URL against the active document and records the window.
    pub fn open_presenter(&mut self, url: &str) -> Result<(), String> {
        let inst = self.active_instance().ok_or("No active instance")?.clone();
        let source = self
            .tab_managers
            .get(&inst.instance_id)
            .map(|tm| tm.active_tab().url.clone())
            .ok_or("No active document")?;
        self.presenter = Some(PresenterWindowSpec::new(
            &source,
            url,
            &inst.origin,
            self.allow_dev_http,
        )?);
        self.show_presenter(&inst.origin);
        Ok(())
    }

    /// Loads the recorded presenter URL in its own window, on the instance's partition.
    fn show_presenter(&mut self, origin: &str) {
        let Some(url) = self.presenter.as_ref().map(|p| p.url().to_owned()) else {
            return;
        };
        self.presenter_webview
            .bind_tab(origin, &url, self.allow_dev_http);
        let config = PartitionStorageSpec::for_instance(
            &self.webview_storage_root(),
            origin,
            self.allow_dev_http,
        )
        .ok()
        .and_then(|storage| {
            WebViewAttachConfig::validated(storage, &url, self.allow_dev_http)
                .ok()
                .map(WebViewAttachConfig::pinned_document)
        });
        if let Some(config) = config {
            // Always a fresh attach: a new session token must be a new document.
            self.presenter_webview_host
                .detach(&mut self.presenter_webview);
            if self
                .presenter_webview_host
                .attach(&mut self.presenter_webview, &config)
                .is_ok()
            {
                let _ = self
                    .presenter_webview_host
                    .sync_theme_preference(self.theme_sync.preference());
            }
        }
        if let Some(window) = &self.presenter_window {
            window.open();
        }
    }

    /// Unloads the presenter and hides its window.
    pub(crate) fn close_presenter(&mut self) {
        if self.presenter.is_some()
            && let Some(window) = &self.presenter_window
        {
            window.close();
        }
        self.presenter_closed_by_user();
    }

    /// The window is already closing: only forget the document.
    pub fn presenter_closed_by_user(&mut self) {
        self.presenter = None;
        self.presenter_webview_host
            .detach(&mut self.presenter_webview);
    }

    pub fn open_external_from_bridge(
        &mut self,
        url: &str,
        now_ms: u64,
        tx: Option<&mut Tx>,
    ) -> Result<(), String> {
        let url = https_url(url)?;
        let cutoff = now_ms.saturating_sub(EXTERNAL_OPEN_WINDOW_MS);
        self.bridge_external_opens.retain(|(at, _)| *at > cutoff);
        if self.bridge_external_opens.len() >= MAX_EXTERNAL_OPENS {
            return Err("Too many links opened at once".into());
        }
        if let Some(tx) = tx {
            tx.open_url_redacted(&url)
                .map_err(|_| "Could not open the link")?;
        }
        self.bridge_external_opens.push((now_ms, url));
        Ok(())
    }
}
