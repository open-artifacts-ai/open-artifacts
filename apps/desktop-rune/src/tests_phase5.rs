//! Phase 5: local folder sync, presenter pinning, page-requested links and `workspace-ready`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::folder_sync::{
    ChangeSet, FOLDER_UNAVAILABLE, FolderRecord, FolderSyncEngine, FolderUploader,
    REGISTRY_FILE_NAME, ScanLimits, SkipReason, SyncState, UPLOAD_UNAVAILABLE, UnavailableUploader,
    UploadBatch, UploadError, classify_path, is_conflict_copy, read_bounded, scan_folder,
};
use rune::{Env, Runtime, Tx};

use crate::state::{AppState, DesktopScreen, QuitPromptKind, SettingsSection};
use crate::webview::{
    PresenterWindowSpec, WorkspaceBridgeRequest, handle_workspace_bridge_message,
};
use crate::webview_platform::headless::HeadlessWebViewBackend;
use crate::webview_platform::{
    WebViewAttachConfig, WebViewHostCoordinator, workspace_bridge_bootstrap_js,
};
use crate::workspace_actions::OPEN_PRESENTER_JS;

const HQ: &str = "https://hq.open-artifacts.app";
const SESSION: &str = "abcdefghijklmnopqrstuv";

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "oa-rune-p5-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        Self(fs::canonicalize(path).unwrap())
    }

    fn sub(&self, name: &str) -> PathBuf {
        let path = self.0.join(name);
        fs::create_dir_all(&path).unwrap();
        path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write(root: &Path, rel: &str, body: &str) {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap();
}

struct Accepting;

impl FolderUploader for Accepting {
    fn upload(
        &self,
        _: &FolderRecord,
        _: &ChangeSet,
        _: &mut UploadBatch,
    ) -> Result<(), UploadError> {
        Ok(())
    }
}

#[test]
fn path_rules_match_electron_safety() {
    for ok in ["a.md", "deep/b.HTML", "c.pdf", "d.json", "e.png"] {
        assert!(classify_path(ok).is_ok(), "{ok}");
    }
    for (path, reason) in [
        ("../a.md", SkipReason::PathTraversal),
        ("..\\secret.md", SkipReason::PathTraversal),
        ("\\a.md", SkipReason::PathTraversal),
        ("node_modules\\a.md", SkipReason::PathTraversal),
        ("sub\\.env.md", SkipReason::PathTraversal),
        ("/a.md", SkipReason::PathTraversal),
        (".git/a.md", SkipReason::HiddenDir),
        ("x/node_modules/a.md", SkipReason::HiddenDir),
        (".hidden.md", SkipReason::HiddenDir),
        (".DS_Store", SkipReason::OsJunk),
        (".env.local", SkipReason::SensitiveFile),
        ("key.pem", SkipReason::SensitiveFile),
        ("x-credentials.json", SkipReason::SensitiveFile),
        ("~$doc.docx", SkipReason::Lockfile),
        ("con.md", SkipReason::ReservedName),
        ("a.exe", SkipReason::UnsupportedExt),
    ] {
        assert_eq!(classify_path(path), Err(reason), "{path}");
    }
    assert!(is_conflict_copy("f/Budget (conflict 2026-12-10 18-30).pdf"));
    assert!(is_conflict_copy("Budget (conflict 2026-12-10 18-30) (2)"));
    assert!(!is_conflict_copy("Budget (conflicted).pdf"));
}

#[cfg(unix)]
#[test]
fn scan_never_follows_symlinks_or_hard_links_out_of_the_root() {
    use std::os::unix::fs::symlink;
    let tmp = TempDir::new();
    let (root, outside) = (tmp.sub("root"), tmp.sub("outside"));
    write(&root, "ok.md", "ok");
    write(&outside, "secret.md", "secret");
    write(&outside, "linked.md", "linked");
    symlink(outside.join("secret.md"), root.join("leak.md")).unwrap();
    symlink(&outside, root.join("leakdir")).unwrap();
    fs::hard_link(outside.join("linked.md"), root.join("hard.md")).unwrap();

    let scan = scan_folder(&root, &ScanLimits::default()).unwrap();
    assert_eq!(scan.files.keys().collect::<Vec<_>>(), ["ok.md"]);
    for name in ["leak.md", "leakdir", "hard.md"] {
        assert!(scan.skipped_paths.contains(name), "{name}");
    }

    // The root itself being swapped for a symlink fails closed.
    let link = tmp.0.join("rootlink");
    symlink(&root, &link).unwrap();
    assert!(scan_folder(&link, &ScanLimits::default()).is_err());
}

#[test]
fn limits_bound_the_scan_and_never_invent_deletions() {
    let tmp = TempDir::new();
    let root = tmp.sub("root");
    write(&root, "a.md", "a");
    write(&root, "b.md", "b");
    let mut engine = FolderSyncEngine::in_memory();
    let id = engine.add_folder(&root, HQ, "root").unwrap();
    engine.sync_now(&id, &Accepting, 1).unwrap();

    engine.limits.max_files = 1;
    let changes = engine.rescan(&id).unwrap();
    assert!(changes.deleted.is_empty());
    assert!(matches!(
        engine.status(&id).unwrap().state,
        SyncState::Error(_)
    ));
    assert!(engine.sync_now(&id, &Accepting, 2).is_err());

    engine.limits = ScanLimits {
        max_doc_bytes: 1,
        ..ScanLimits::default()
    };
    write(&root, "a.md", "too big now");
    let changes = engine.rescan(&id).unwrap();
    assert_eq!(changes.modified, ["a.md"]);
    assert!(changes.deleted.is_empty());
}

#[test]
fn sha256_diff_detects_adds_edits_deletes_and_conflicts() {
    let tmp = TempDir::new();
    let root = tmp.sub("root");
    write(&root, "keep.md", "abc");
    write(&root, "gone.md", "x");
    let mut engine = FolderSyncEngine::in_memory();
    let id = engine.add_folder(&root, HQ, "root").unwrap();
    assert_eq!(engine.status(&id).unwrap().pending_changes, 2);
    engine.sync_now(&id, &Accepting, 7).unwrap();
    let status = engine.status(&id).unwrap();
    assert_eq!(
        (status.pending_changes, status.last_synced_at),
        (0, Some(7))
    );
    assert_eq!(
        engine.records().next().unwrap().baseline["keep.md"],
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );

    write(&root, "keep.md", "abd");
    write(
        &root,
        "new.md",
        "<<<<<<< mine\na\n=======\nb\n>>>>>>> theirs\n",
    );
    write(&root, "keep (conflict 2026-12-10 18-30).md", "other");
    fs::remove_file(root.join("gone.md")).unwrap();
    let changes = engine.rescan(&id).unwrap();
    assert!(changes.added.is_empty(), "conflict-marked files stay local");
    assert_eq!(changes.modified, ["keep.md"]);
    assert_eq!(changes.deleted, ["gone.md"]);
    assert_eq!(engine.status(&id).unwrap().conflict_count, 2);
}

#[test]
fn only_an_acknowledged_upload_clears_pending_changes() {
    let tmp = TempDir::new();
    let root = tmp.sub("root");
    write(&root, "a.md", "a");
    let mut engine = FolderSyncEngine::in_memory();
    let id = engine.add_folder(&root, HQ, "root").unwrap();
    assert_eq!(
        engine.sync_now(&id, &UnavailableUploader, 1),
        Err(UPLOAD_UNAVAILABLE.to_owned())
    );
    let status = engine.status(&id).unwrap();
    assert_eq!((status.pending_changes, status.last_synced_at), (1, None));
    assert_eq!(status.state, SyncState::Idle, "still pending, not broken");

    // A vanished folder keeps its pending count.
    fs::remove_dir_all(&root).unwrap();
    engine.rescan_all();
    assert_eq!(engine.status(&id).unwrap().pending_changes, 1);
}

#[test]
fn registry_persists_atomically_and_refuses_symlinks() {
    let tmp = TempDir::new();
    let (data, root) = (tmp.sub("data"), tmp.sub("root"));
    write(&root, "a.md", "a");
    let mut engine = FolderSyncEngine::open(&data);
    let id = engine.add_folder(&root, HQ, "root").unwrap();
    assert!(engine.add_folder(&root, HQ, "again").is_err());
    engine.set_paused(&id, true).unwrap();

    let file = data.join(REGISTRY_FILE_NAME);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert_eq!(fs::read_dir(&data).unwrap().count(), 1, "no temp files");

    let mut reloaded = FolderSyncEngine::open(&data);
    reloaded.rescan_all();
    assert_eq!(reloaded.status(&id).unwrap().state, SyncState::Paused);
    reloaded.remove(&id).unwrap();
    assert!(root.join("a.md").exists());
    assert!(FolderSyncEngine::open(&data).records().next().is_none());

    #[cfg(unix)]
    {
        let victim = tmp.0.join("victim");
        fs::write(&victim, "untouched").unwrap();
        fs::remove_file(&file).unwrap();
        std::os::unix::fs::symlink(&victim, &file).unwrap();
        let mut engine = FolderSyncEngine::open(&data);
        assert!(engine.load_error().is_some());
        assert!(engine.add_folder(&root, HQ, "root").is_err());
        assert!(engine.records().next().is_none());
        assert_eq!(fs::read_to_string(&victim).unwrap(), "untouched");
    }
}

fn app_with_folder(tmp: &TempDir) -> (AppState, String, PathBuf) {
    let mut s = AppState::default_demo();
    for tm in s.tab_managers.values_mut() {
        for id in tm.snapshot().dirty_tab_ids {
            tm.mark_tab_dirty(&id, false);
        }
    }
    s.load_synced_folders(FolderSyncEngine::in_memory());
    let root = tmp.sub("root");
    write(&root, "a.md", "a");
    s.add_synced_folder(&root);
    let id = s.folders[0].folder_id.clone();
    (s, id, root)
}

#[test]
fn pending_folder_changes_block_sign_out_and_removal() {
    let tmp = TempDir::new();
    let (mut s, id, root) = app_with_folder(&tmp);
    let instance = s.folders[0].instance_id.clone();
    write(&root, "b.md", "added after the last scan");

    assert!(!s.confirm_sign_out_instance(&instance));
    assert!(!s.confirm_remove_instance(&instance));
    assert_eq!(s.pending_folder_changes(), 2);
    s.set_folder_paused(&id, true);
    assert!(
        !s.confirm_sign_out_instance(&instance),
        "paused still counts"
    );

    s.set_folder_paused(&id, false);
    s.folder_uploader = Arc::new(Accepting);
    s.sync_folder_now(&id);
    assert!(s.confirm_sign_out_instance(&instance));
    assert!(s.folders[0].paused);
}

#[test]
fn stop_syncing_asks_in_a_dialog_and_keeps_files() {
    let tmp = TempDir::new();
    let (mut s, id, root) = app_with_folder(&tmp);
    s.screen = DesktopScreen::Settings;
    s.settings_section = SettingsSection::SyncedFolders;
    s.folder_details = Some(id.clone());
    s.folder_stop_confirm = Some(id.clone());
    let mut rt = Runtime::new(s, crate::ui::view, (390.0, 844.0), Env::new(false, 2.0));
    rt.frame(0.0);
    assert!(rt.find("folder-stop-dialog").is_some());
    rt.update(|s: &mut AppState, _: &mut Tx| s.remove_folder(&id));
    assert!(rt.state.folders.is_empty());
    assert!(!rt.state.folder_sync.contains(&id));
    assert!(root.join("a.md").exists());
}

#[test]
fn a_moved_folder_can_be_located_again() {
    let tmp = TempDir::new();
    let (data, root) = (tmp.sub("data"), tmp.sub("root"));
    write(&root, "a.md", "a");
    let mut engine = FolderSyncEngine::open(&data);
    let id = engine.add_folder(&root, HQ, "root").unwrap();
    engine.sync_now(&id, &Accepting, 1).unwrap();
    let moved = tmp.0.join("moved");
    fs::rename(&root, &moved).unwrap();
    engine.rescan(&id);
    assert_eq!(
        engine.status(&id).unwrap().state,
        SyncState::Error(FOLDER_UNAVAILABLE.into())
    );
    engine.relocate(&id, &moved).unwrap();
    let status = engine.status(&id).unwrap();
    assert_eq!((status.state, status.pending_changes), (SyncState::Idle, 0));
}

#[cfg(unix)]
#[test]
fn reads_refuse_swapped_parents_symlinks_and_hard_links() {
    use std::os::unix::fs::symlink;
    let tmp = TempDir::new();
    let (root, outside) = (tmp.sub("root"), tmp.sub("outside"));
    write(&outside, "a.md", "secret");
    symlink(&outside, root.join("sub")).unwrap();
    symlink(outside.join("a.md"), root.join("link.md")).unwrap();
    for path in [root.join("sub/a.md"), root.join("link.md")] {
        let meta = fs::metadata(&path).unwrap();
        assert!(read_bounded(Some(&root), &path, &meta, 100).is_none());
    }
    fs::hard_link(outside.join("a.md"), root.join("hard.md")).unwrap();
    let meta = fs::metadata(root.join("hard.md")).unwrap();
    assert!(read_bounded(Some(&root), &root.join("hard.md"), &meta, 100).is_none());
}

#[test]
fn quitting_with_pending_folder_changes_is_deferred() {
    let tmp = TempDir::new();
    let (s, _, _) = app_with_folder(&tmp);
    let mut rt = Runtime::new(s, crate::ui::view, (1280.0, 800.0), Env::new(false, 2.0));
    rt.frame(0.0);
    rt.update(|s: &mut AppState, tx: &mut Tx| crate::desktop::request_quit(s, tx));
    rt.frame(0.1);
    assert!(rt.find("quit-guard-modal").is_some());
    let prompt = rt.state.quit_prompt.clone().map(|(kind, _)| kind);
    assert_eq!(prompt, Some(QuitPromptKind::QuitApp));
}

#[test]
fn presenter_spec_is_pinned_to_the_active_deck() {
    let deck = format!("{HQ}/a/deck1/v/2");
    let good = format!("{HQ}/a/deck1/v/2/presenter#session={SESSION}");
    let spec = PresenterWindowSpec::new(&deck, &good, HQ, false).unwrap();
    assert_eq!((spec.url(), spec.instance_origin()), (good.as_str(), HQ));

    for bad in [
        format!("https://evil.example/a/deck1/v/2/presenter#session={SESSION}"),
        format!("http://hq.open-artifacts.app/a/deck1/v/2/presenter#session={SESSION}"),
        format!("https://u:p@hq.open-artifacts.app/a/deck1/v/2/presenter#session={SESSION}"),
        format!("{HQ}/a/other/v/2/presenter#session={SESSION}"),
        format!("{HQ}/a/deck1/v/0/presenter#session={SESSION}"),
        format!("{HQ}/a/deck1/v/2/present#session={SESSION}"),
        format!("{HQ}/a/deck1/v/2/presenter?x=1#session={SESSION}"),
        format!("{HQ}/a/deck1/v/2/presenter?#session={SESSION}"),
        format!("{HQ}/a/deck1/v/2/presenter#session=short"),
        format!("{HQ}/a/deck1/v/2/presenter"),
    ] {
        assert!(
            PresenterWindowSpec::new(&deck, &bad, HQ, false).is_err(),
            "{bad}"
        );
    }
    for source in [
        format!("{HQ}/library"),
        format!("{HQ}/a/deck1/v/02"),
        "https://u:p@hq.open-artifacts.app/a/deck1".into(),
    ] {
        assert!(PresenterWindowSpec::new(&source, &good, HQ, false).is_err());
    }
    let foreign = r#"{"action":"open-presenter","url":"https://evil.example/a/d/v/1/presenter"}"#;
    assert!(bridge(foreign).is_err());

    let local = "http://localhost:8787";
    let source = format!("{local}/a/d/full");
    let target = format!("{local}/a/d/v/1/presenter#session={SESSION}");
    assert!(PresenterWindowSpec::new(&source, &target, local, true).is_ok());
    assert!(PresenterWindowSpec::new(&source, &target, local, false).is_err());
}

fn bridge(json: &str) -> Result<WorkspaceBridgeRequest, String> {
    handle_workspace_bridge_message(json, &format!("{HQ}/"), true, HQ)
}

#[test]
fn page_links_are_https_only_and_rate_limited() {
    for action in ["open-external", "copy-link"] {
        assert!(
            bridge(&format!(
                r#"{{"action":"{action}","url":"https://example.com/x"}}"#
            ))
            .is_ok()
        );
        for url in [
            "http://example.com",
            "http://localhost:1",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "open-artifacts://settings",
            "https://u:p@example.com",
        ] {
            assert!(
                bridge(&format!(r#"{{"action":"{action}","url":"{url}"}}"#)).is_err(),
                "{action} {url}"
            );
        }
    }
    let mut s = AppState::default_demo();
    for _ in 0..5 {
        s.open_external_from_bridge("https://example.com", 1_000, None)
            .unwrap();
    }
    assert!(
        s.open_external_from_bridge("https://example.com", 1_000, None)
            .is_err()
    );
    assert!(
        s.open_external_from_bridge("https://example.com", 20_000, None)
            .is_ok()
    );
}

#[test]
fn presenter_command_waits_for_workspace_ready() {
    let tmp = TempDir::new();
    let mut s = AppState::default_demo();
    s.webview_host = WebViewHostCoordinator::new(Box::new(HeadlessWebViewBackend::new()));
    let storage = crate::webview::PartitionStorageSpec::for_instance(&tmp.0, HQ, false).unwrap();
    let config = WebViewAttachConfig::validated(storage, format!("{HQ}/a/deck1"), false).unwrap();
    s.webview_host.attach(&mut s.webview, &config).unwrap();
    let presented = |s: &AppState| s.presenter_queued;

    s.request_presenter();
    assert!(presented(&s), "held until the page is ready");
    s.apply_workspace_bridge_request(bridge(r#"{"action":"workspace-ready"}"#).unwrap(), None)
        .unwrap();
    assert!(!presented(&s), "flushed once");
    s.request_presenter();
    assert!(!presented(&s), "ready dispatches at once");

    let id = s.registry.active_instance_id.clone().unwrap();
    let tab = s.tab_managers[&id].active_tab().url.clone();
    let url = format!("{tab}/v/1/presenter#session={SESSION}");
    s.apply_workspace_bridge_request(
        WorkspaceBridgeRequest::OpenPresenter { url: url.clone() },
        None,
    )
    .unwrap();
    assert_eq!(
        s.presenter.as_ref().map(PresenterWindowSpec::url),
        Some(url.as_str())
    );

    // Queued, then the document changes before it is ready: dropped.
    s.workspace_ready = false;
    s.request_presenter();
    s.activate_tab(None, "tab_home");
    assert!(!presented(&s));
    s.activate_tab(
        None,
        &s.tab_managers[&id].snapshot().visible_tabs[0].id.clone(),
    );
    // Ready while Settings is open: abandoned, not dispatched.
    s.request_presenter();
    s.screen = DesktopScreen::Settings;
    s.mark_workspace_ready();
    assert!(!presented(&s));
    s.screen = DesktopScreen::Workspace;
    s.open_presenter(&url).unwrap();

    // A new document is not ready and drops the old presenter.
    s.activate_tab(None, "tab_home");
    assert!(!s.workspace_ready && s.presenter.is_none());
    s.request_presenter();
    assert!(presented(&s));
    let other = s.registry.instances[1].instance_id.clone();
    s.switch_instance(&other);
    assert!(!presented(&s), "never carried to another instance");
    assert!(OPEN_PRESENTER_JS.contains("oa-open-presenter"));
    assert!(
        workspace_bridge_bootstrap_js("oa")
            .unwrap()
            .contains("workspace-ready")
    );
}
