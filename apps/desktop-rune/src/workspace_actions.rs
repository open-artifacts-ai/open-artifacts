//! `AppState` actions for synced folders, the presenter window and page-requested links.

use std::path::Path;

use rune::{FileDialogOptions, FileDialogResult, Tx};

use crate::folder_sync::{FolderSyncEngine, SyncState};
use crate::instances::{InstanceConnectionStatus, now_millis};
use crate::state::{AppState, DesktopScreen, SyncedFolderInfo};
use crate::webview::{PresenterWindowSpec, https_url};

/// What the workspace page listens for to start presenting (`page-commands.ts`).
pub const OPEN_PRESENTER_JS: &str =
    "window.dispatchEvent(new Event(\"oa-open-presenter\",{cancelable:true}));";
const MAX_EXTERNAL_OPENS: usize = 5;
const EXTERNAL_OPEN_WINDOW_MS: u64 = 10_000;

impl AppState {
    /// Makes `engine` the source of truth for the folder list and scans it.
    pub fn load_synced_folders(&mut self, engine: FolderSyncEngine) {
        self.folder_error = engine.load_error().map(str::to_owned);
        self.folder_sync = engine;
        self.folders.clear();
        self.rescan_folders();
    }

    pub fn rescan_folders(&mut self) {
        self.folder_sync.rescan_all();
        self.refresh_folder_views();
    }

    /// Mirrors engine records into the view list. Folders of unknown instances stay on disk
    /// but are not listed.
    fn refresh_folder_views(&mut self) {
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
                        SyncState::Error(error) => Some(error),
                        _ => None,
                    },
                    conflict_count: status.conflict_count,
                    last_synced_at: status.last_synced_at,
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
        self.folder_sync.rescan(folder_id);
        self.refresh_folder_views();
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

    pub fn sync_folder_now(&mut self, folder_id: &str) {
        self.folder_error = None;
        let connected = self.folders.iter().any(|f| {
            f.folder_id == folder_id
                && self
                    .registry
                    .get_by_id(&f.instance_id)
                    .is_some_and(|i| i.status == InstanceConnectionStatus::Connected)
        });
        if !connected {
            self.folder_error = Some("Sign in to this instance to upload edits".into());
            return;
        }
        let uploader = self.folder_uploader.clone();
        if let Err(error) = self
            .folder_sync
            .sync_now(folder_id, uploader.as_ref(), now_millis())
        {
            self.folder_error = Some(error);
        }
        self.refresh_folder_views();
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
            self.settings_section = crate::state::SettingsSection::SyncedFolders;
            self.status_line = "Some folder changes are still pending".into();
        }
    }

    /// Stops syncing a folder, asking once more if edits are still pending.
    pub fn remove_folder(&mut self, folder_id: &str) {
        self.folder_error = None;
        self.folder_sync.rescan(folder_id);
        self.refresh_folder_views();
        let pending = self
            .folders
            .iter()
            .any(|f| f.folder_id == folder_id && f.pending_changes > 0);
        if pending && self.folder_remove_confirm.as_deref() != Some(folder_id) {
            self.folder_remove_confirm = Some(folder_id.to_owned());
            return;
        }
        self.folder_remove_confirm = None;
        if self.folder_sync.contains(folder_id)
            && let Err(error) = self.folder_sync.remove(folder_id)
        {
            self.folder_error = Some(error);
            return;
        }
        self.folders.retain(|f| f.folder_id != folder_id);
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
        match self.folder_sync.add_folder(root, &origin, &name) {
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
        self.flush_presenter_command();
    }

    fn flush_presenter_command(&mut self) {
        if self.workspace_ready
            && self.presenter_queued
            && self
                .webview_host
                .backend_mut()
                .evaluate_script(OPEN_PRESENTER_JS)
                .is_ok()
        {
            self.presenter_queued = false;
        }
    }

    /// Validates the page's presenter URL against the active document and records the window.
    pub fn open_presenter(&mut self, url: &str) -> Result<(), String> {
        let inst = self.active_instance().ok_or("No active instance")?;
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
        Ok(())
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
