//! Phase 6: the HTTPS folder uploader against a loopback server, the background folder worker,
//! the `window.oaDesktop` shim, the presenter window state and the Settings tab frame.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use rune::{Env, Runtime, Tx};
use serde_json::{Value, json};

use crate::credentials::SessionSecret;
use crate::folder_sync::{FolderSyncEngine, SyncState, UploadError};
use crate::state::{AppState, DeferredAction, DesktopScreen, SettingsSection};
use crate::sync_transport::{FolderDone, FolderJob, FolderWorker, HttpsFolderUploader};
use crate::webview_platform::headless::HeadlessWebViewBackend;
use crate::webview_platform::{WebViewHostCoordinator, workspace_bridge_bootstrap_js};

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "oa-rune-p6-{}-{}",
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

#[derive(Clone, Debug)]
struct Seen {
    method: String,
    path: String,
    auth: Option<String>,
    body: Vec<u8>,
}

impl Seen {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }

    fn line(&self) -> String {
        format!("{} {}", self.method, self.path)
    }
}

/// A one-thread HTTP/1.1 server on an ephemeral loopback port. `respond` picks status and body;
/// `{origin}` in a body is replaced with the server's origin.
struct Server {
    origin: String,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Server {
    fn start(respond: impl Fn(&Seen) -> (u16, String) + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (log, base) = (Arc::clone(&seen), origin.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    continue;
                }
                let mut parts = line.split_whitespace();
                let method = parts.next().unwrap_or("").to_owned();
                let path = parts.next().unwrap_or("").to_owned();
                let (mut auth, mut length) = (None, 0usize);
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                        break;
                    }
                    if let Some((name, value)) = header.split_once(':') {
                        match name.to_ascii_lowercase().as_str() {
                            "authorization" => auth = Some(value.trim().to_owned()),
                            "content-length" => length = value.trim().parse().unwrap(),
                            _ => {}
                        }
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let request = Seen {
                    method,
                    path,
                    auth,
                    body,
                };
                let (status, reply) = respond(&request);
                log.lock().unwrap().push(request);
                let reply = reply.replace("{origin}", &base);
                let location = if (300..400).contains(&status) {
                    "Location: http://127.0.0.1:9/steal\r\n"
                } else {
                    ""
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} X\r\n{location}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                );
            }
        });
        Self { origin, seen }
    }

    fn lines(&self) -> Vec<String> {
        self.seen.lock().unwrap().iter().map(Seen::line).collect()
    }

    fn take(&self) -> Vec<Seen> {
        std::mem::take(&mut *self.seen.lock().unwrap())
    }
}

/// The routes a healthy instance serves to the uploader.
fn healthy(request: &Seen) -> (u16, String) {
    static NEXT: AtomicUsize = AtomicUsize::new(1);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    match (request.method.as_str(), request.path.as_str()) {
        ("POST", "/api/v1/folders") => (201, r#"{"id":"fold1"}"#.into()),
        ("POST", "/api/v1/artifacts") => {
            let id = request.json()["id"]
                .as_str()
                .map_or_else(|| format!("art{n}"), str::to_owned);
            (201, json!({"id": id, "version": 1}).to_string())
        }
        ("POST", "/api/v1/uploads") => (
            201,
            r#"{"uploadId":"up1","artifactId":"artbin","url":"{origin}/api/v1/uploads/up1?sig=s"}"#
                .into(),
        ),
        ("PUT", _) => (204, String::new()),
        ("POST", p) if p.ends_with("/versions") => (201, r#"{"id":"x","version":2}"#.into()),
        ("DELETE", _) => (204, String::new()),
        _ => (404, "{}".into()),
    }
}

fn token() -> Option<SessionSecret> {
    Some(SessionSecret::new("tok-123").unwrap())
}

fn uploader() -> HttpsFolderUploader {
    HttpsFolderUploader::new(true)
}

fn folder(tmp: &TempDir, origin: &str) -> (FolderSyncEngine, String, PathBuf) {
    let root = tmp.sub("Notes");
    write(&root, "a.md", "# A");
    let mut engine = FolderSyncEngine::in_memory();
    let id = engine.add_folder(&root, origin, "Notes").unwrap();
    (engine, id, root)
}

fn sync(engine: &mut FolderSyncEngine, id: &str, now: u64) -> Result<(), String> {
    engine.sync_now_with(id, token(), &uploader(), now)
}

#[test]
fn upload_publishes_over_the_real_routes_and_clears_pending() {
    let server = Server::start(healthy);
    let tmp = TempDir::new();
    let (mut engine, id, root) = folder(&tmp, &server.origin);
    fs::write(root.join("logo.png"), [0x89, b'P', 0, 1]).unwrap();
    engine.rescan(&id);
    assert_eq!(engine.status(&id).unwrap().pending_changes, 2);

    sync(&mut engine, &id, 42).unwrap();
    let status = engine.status(&id).unwrap();
    assert_eq!(status.pending_changes, 0);
    assert_eq!(status.last_synced_at, Some(42));
    assert_eq!(status.state, SyncState::Idle);

    let seen = server.take();
    let lines: Vec<String> = seen.iter().map(Seen::line).collect();
    assert_eq!(
        lines,
        [
            "POST /api/v1/folders",
            "POST /api/v1/artifacts",
            "POST /api/v1/uploads",
            "PUT /api/v1/uploads/up1?sig=s",
            "POST /api/v1/artifacts",
        ]
    );
    for request in &seen {
        let expected = (request.method != "PUT").then(|| "Bearer tok-123".to_owned());
        assert_eq!(request.auth, expected, "{}", request.line());
    }
    assert_eq!(seen[0].json(), json!({"name": "Notes"}));
    assert_eq!(
        seen[1].json(),
        json!({"title": "a", "visibility": "private", "folderId": "fold1",
               "format": "markdown", "content": "# A"})
    );
    assert_eq!(seen[2].json()["path"], "logo.png");
    assert_eq!(seen[2].json()["contentType"], "image/png");
    assert_eq!(seen[2].json()["size"], 4);
    assert_eq!(seen[3].body, [0x89, b'P', 0, 1]);
    assert_eq!(seen[4].json()["id"], "artbin");
    assert_eq!(
        seen[4].json()["files"],
        json!({"logo.png": {"uploadId": "up1"}})
    );

    // An edit publishes a guarded new version; a delete archives the page.
    write(&root, "a.md", "# A2");
    fs::remove_file(root.join("logo.png")).unwrap();
    engine.rescan(&id);
    sync(&mut engine, &id, 43).unwrap();
    let seen = server.take();
    let art = seen[0].path.clone();
    assert!(
        art.starts_with("/api/v1/artifacts/art") && art.ends_with("/versions"),
        "{art}"
    );
    assert_eq!(seen[0].json()["expectedVersion"], 1);
    assert_eq!(seen[0].json()["content"], "# A2");
    assert_eq!(seen[1].line(), "DELETE /api/v1/artifacts/artbin");

    // A rename keeps the same page.
    fs::rename(root.join("a.md"), root.join("b.md")).unwrap();
    engine.rescan(&id);
    sync(&mut engine, &id, 44).unwrap();
    let seen = server.take();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].path, art);
    assert_eq!(seen[0].json()["title"], "b");
    assert_eq!(engine.status(&id).unwrap().pending_changes, 0);
}

#[test]
fn remote_ids_survive_a_restart() {
    let server = Server::start(healthy);
    let tmp = TempDir::new();
    let data = tmp.sub("data");
    let root = tmp.sub("Notes");
    write(&root, "a.md", "# A");
    let mut engine = FolderSyncEngine::open(&data);
    let id = engine.add_folder(&root, &server.origin, "Notes").unwrap();
    sync(&mut engine, &id, 1).unwrap();
    server.take();

    let mut reopened = FolderSyncEngine::open(&data);
    write(&root, "a.md", "# again");
    sync(&mut reopened, &id, 2).unwrap();
    assert!(server.lines()[0].ends_with("/versions"));
}

#[test]
fn a_server_error_keeps_only_the_unsent_edits_pending() {
    let server = Server::start(|r| {
        if r.path == "/api/v1/artifacts" && r.json()["title"] == "b" {
            (503, "{}".into())
        } else {
            healthy(r)
        }
    });
    let tmp = TempDir::new();
    let (mut engine, id, root) = folder(&tmp, &server.origin);
    write(&root, "b.md", "b");
    engine.rescan(&id);

    assert!(sync(&mut engine, &id, 1).is_err());
    let status = engine.status(&id).unwrap();
    assert_eq!(status.pending_changes, 1, "a.md was acknowledged");
    assert_eq!(status.state, SyncState::Offline);
    assert_eq!(status.last_synced_at, None);
}

#[test]
fn a_dead_server_reads_as_offline_not_error() {
    let origin = {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port())
    };
    let tmp = TempDir::new();
    let (mut engine, id, _) = folder(&tmp, &origin);
    assert!(sync(&mut engine, &id, 1).is_err());
    let status = engine.status(&id).unwrap();
    assert_eq!(status.state, SyncState::Offline);
    assert_eq!(status.pending_changes, 1);
}

#[test]
fn no_token_or_a_rejected_token_asks_to_sign_in_without_breaking_the_folder() {
    let server = Server::start(|_| (401, "{}".into()));
    let tmp = TempDir::new();
    let (mut engine, id, _) = folder(&tmp, &server.origin);

    let err = engine.sync_now_with(&id, None, &uploader(), 1).unwrap_err();
    assert_eq!(err, UploadError::AuthRequired.message());
    assert!(server.lines().is_empty(), "nothing is sent without a token");
    assert_eq!(engine.status(&id).unwrap().state, SyncState::Offline);

    let err = sync(&mut engine, &id, 2).unwrap_err();
    assert_eq!(err, UploadError::AuthRequired.message());
    assert_eq!(engine.status(&id).unwrap().pending_changes, 1);
}

#[test]
fn redirects_and_plain_http_are_refused() {
    let server = Server::start(|_| (307, String::new()));
    let tmp = TempDir::new();
    let (mut engine, id, _) = folder(&tmp, &server.origin);
    assert!(sync(&mut engine, &id, 1).unwrap_err().contains("redirect"));
    assert_eq!(server.lines().len(), 1, "the redirect is not followed");
    assert_eq!(engine.status(&id).unwrap().pending_changes, 1);

    // Outside dev mode even loopback http is refused before anything is sent.
    server.take();
    let strict = HttpsFolderUploader::new(false);
    assert!(engine.sync_now_with(&id, token(), &strict, 2).is_err());
    assert!(server.lines().is_empty());

    // A signed upload URL may not downgrade to plain http elsewhere.
    let server = Server::start(|r| {
        if r.path == "/api/v1/uploads" {
            (
                201,
                r#"{"uploadId":"u","url":"http://evil.example/u"}"#.into(),
            )
        } else {
            healthy(r)
        }
    });
    let tmp = TempDir::new();
    let (mut engine, id, root) = folder(&tmp, &server.origin);
    fs::write(root.join("p.pdf"), b"%PDF").unwrap();
    engine.rescan(&id);
    assert!(sync(&mut engine, &id, 3).is_err());
    assert_eq!(engine.status(&id).unwrap().pending_changes, 1);
}

#[test]
fn a_page_changed_on_the_web_is_never_overwritten() {
    let server = Server::start(|r| {
        if r.path.ends_with("/versions") {
            (409, r#"{"error":{"code":"version_conflict"}}"#.into())
        } else {
            healthy(r)
        }
    });
    let tmp = TempDir::new();
    let (mut engine, id, root) = folder(&tmp, &server.origin);
    sync(&mut engine, &id, 1).unwrap();
    write(&root, "a.md", "local edit");
    write(&root, "c.md", "new");
    engine.rescan(&id);

    let err = sync(&mut engine, &id, 2).unwrap_err();
    assert!(err.contains("a.md") && err.contains("changed"), "{err}");
    let status = engine.status(&id).unwrap();
    assert_eq!(status.pending_changes, 1, "c.md still uploaded");
    assert!(matches!(status.state, SyncState::Error(_)));
}

#[test]
fn many_deletions_are_not_sent() {
    let server = Server::start(healthy);
    let tmp = TempDir::new();
    let (mut engine, id, root) = folder(&tmp, &server.origin);
    for n in 0..6 {
        write(&root, &format!("f{n}.md"), &format!("{n}"));
    }
    engine.rescan(&id);
    sync(&mut engine, &id, 1).unwrap();
    server.take();
    for n in 0..6 {
        fs::remove_file(root.join(format!("f{n}.md"))).unwrap();
    }
    engine.rescan(&id);
    assert!(sync(&mut engine, &id, 2).is_err());
    assert!(server.lines().is_empty(), "{:?}", server.lines());
    assert_eq!(engine.status(&id).unwrap().pending_changes, 6);
}

#[test]
fn a_cancelled_batch_stops_before_the_next_request() {
    let server = Server::start(healthy);
    let tmp = TempDir::new();
    let (mut engine, id, _) = folder(&tmp, &server.origin);
    let job = engine.begin_sync(&id, token()).unwrap();
    engine.set_paused(&id, true).unwrap();
    let done = job.run(&uploader());
    assert!(server.lines().is_empty());
    let _ = engine.finish_sync(done, 1);
    assert_eq!(engine.status(&id).unwrap().state, SyncState::Paused);
    assert_eq!(engine.status(&id).unwrap().pending_changes, 1);
}

#[test]
fn worker_scans_off_the_calling_thread_and_stops_on_drop() {
    let tmp = TempDir::new();
    let (mut engine, id, root) = folder(&tmp, "https://hq.open-artifacts.app");
    write(&root, "b.md", "b");
    let (tx, rx) = mpsc::channel();
    let worker = FolderWorker::spawn(Arc::new(uploader()), move |done| {
        let _ = tx.send((std::thread::current().id(), done));
    })
    .unwrap();
    let job = engine.begin_scan(&id).unwrap();
    assert!(worker.submit(FolderJob::Scan(job)).is_ok());
    // A blocking receive with a deadline: the signal is the delivery itself.
    let (thread, done) = rx.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_ne!(thread, std::thread::current().id());
    let FolderDone::Scan(done) = done else {
        panic!("expected a scan");
    };
    assert!(!engine.apply_scan(done), "no rescan owed");
    assert_eq!(engine.status(&id).unwrap().pending_changes, 2);
    drop(worker);
    assert!(rx.recv().is_err(), "the thread is gone with its sink");
}

/// An app signed in to the demo instance with one folder and a live worker whose results are
/// pumped by the test.
fn app_with_worker(tmp: &TempDir) -> (AppState, mpsc::Receiver<FolderDone>, PathBuf) {
    let root = tmp.sub("Notes");
    write(&root, "a.md", "# A");
    let mut s = AppState::default_demo();
    s.load_synced_folders(FolderSyncEngine::in_memory());
    let (tx, rx) = mpsc::channel();
    s.folder_worker = FolderWorker::spawn(Arc::new(uploader()), move |done| {
        let _ = tx.send(done);
    });
    s.add_synced_folder(&root);
    (s, rx, root)
}

fn pump(s: &mut AppState, rx: &mpsc::Receiver<FolderDone>) {
    let done = rx.recv_timeout(Duration::from_secs(30)).unwrap();
    s.apply_folder_done(done, None);
}

#[test]
fn app_folder_actions_wait_for_the_worker() {
    let tmp = TempDir::new();
    let (mut s, rx, root) = app_with_worker(&tmp);
    assert_eq!(s.folders.len(), 1);
    assert_eq!(s.pending_folder_changes(), 0, "not scanned on this thread");
    assert!(s.folders[0].syncing);
    pump(&mut s, &rx);
    assert_eq!(s.pending_folder_changes(), 1);
    assert!(!s.folders[0].syncing);

    // The sign-out guard scans first, then decides on fresh counts.
    let instance = s.folders[0].instance_id.clone();
    write(&root, "b.md", "b");
    assert!(!s.confirm_sign_out_instance(&instance));
    assert_eq!(
        s.after_scan,
        Some(DeferredAction::SignOut(instance.clone()))
    );
    pump(&mut s, &rx);
    assert_eq!(s.after_scan, None);
    assert_eq!(s.pending_folder_changes(), 2);
    let pending = format!("with {} pending", s.pending_changes_for_instance(&instance));
    assert!(
        s.dialog_error
            .as_deref()
            .is_some_and(|e| e.contains(&pending))
    );
}

#[test]
fn quit_defers_until_the_scan_lands() {
    let tmp = TempDir::new();
    let (mut s, rx, _) = app_with_worker(&tmp);
    pump(&mut s, &rx);
    for tm in s.tab_managers.values_mut() {
        tm.clear_all_dirty();
    }
    let mut rt = Runtime::new(s, crate::ui::view, (1280.0, 800.0), Env::new(false, 1.0));
    rt.frame(0.0);
    rt.update(|s: &mut AppState, tx: &mut Tx| crate::desktop::request_quit(s, tx));
    assert!(rt.state.quit_prompt.is_none(), "still scanning");
    assert_eq!(rt.state.after_scan, Some(DeferredAction::Quit));
    let done = rx.recv_timeout(Duration::from_secs(30)).unwrap();
    rt.update(|s: &mut AppState, tx: &mut Tx| s.apply_folder_done(done, Some(tx)));
    assert!(rt.state.quit_prompt.is_some(), "one edit is pending");
}

#[test]
fn shim_exposes_a_frozen_desktop_bridge_the_dashboard_can_use() {
    let js = workspace_bridge_bootstrap_js("oaDesktopBridge").unwrap();
    assert!(js.contains("Object.defineProperty(window,'oaDesktop'"));
    assert!(js.contains("Object.freeze(desktop)"));
    for member in [
        "isDesktop",
        "themePreference",
        "openPresenter",
        "openExternal",
        "copyLink",
        "onCommand",
        "reportThemePreference",
        // Required by `WorkspaceBridge`: the dashboard calls these whenever isDesktop is true.
        "openAgentsPanel",
        "openSyncedFolders",
        "pickAndAddFolder",
        "openTab",
        "openDesktopSettings",
        "getDesktopSidebarState",
        "subscribeDesktopSidebarState",
    ] {
        assert!(js.contains(&format!("{member}:")), "{member}");
    }
    assert!(
        !js.contains("reportSettingsSlot"),
        "Rune cannot draw a slot"
    );
    assert!(js.find("window!==window.top").unwrap() < js.find("'oaDesktop'").unwrap());
}

#[test]
fn every_shim_message_passes_the_bridge_allowlist() {
    let origin = "https://hq.open-artifacts.app";
    for raw in [
        r#"{"action":"open-presenter","url":"https://hq.open-artifacts.app/a/d/v/1/presenter"}"#,
        r#"{"action":"open-external","url":"https://example.com/"}"#,
        r#"{"action":"copy-link","url":"https://example.com/"}"#,
        r#"{"action":"agents"}"#,
        r#"{"action":"settings"}"#,
        r#"{"action":"folders","folderId":"fld_1"}"#,
        r#"{"action":"pick"}"#,
        r#"{"action":"tab","url":"/a/x","title":"X"}"#,
    ] {
        crate::webview::handle_workspace_bridge_message(raw, origin, true, origin).unwrap();
    }
}

#[test]
fn presenter_window_follows_the_active_instance() {
    let mut s = AppState::default_demo();
    s.presenter_webview_host = WebViewHostCoordinator::new(Box::new(HeadlessWebViewBackend::new()));
    let origin = s.active_instance().unwrap().origin.clone();
    let tab = format!("{origin}/a/deck1");
    let id = s.active_instance().unwrap().instance_id.clone();
    let _ = s.tab_managers.get_mut(&id).unwrap().open_tab(&tab, None);
    s.sync_active_webview(None);
    let url = format!("{tab}/v/1/presenter#session=abcdefghijklmnopqrstuv");

    s.open_presenter(&url).unwrap();
    assert!(s.presenter_webview_host.is_attached());
    assert_eq!(s.presenter_webview.active_url, url);
    assert!(s.webview_visible_for_window(Some("presenter")));

    let other = s.registry.instances[1].instance_id.clone();
    s.switch_instance(&other);
    assert!(s.presenter.is_none() && !s.presenter_webview_host.is_attached());

    s.switch_instance(&id);
    s.sync_active_webview(None);
    s.open_presenter(&url).unwrap();
    assert!(s.confirm_sign_out_instance(&id) || s.dialog_error.is_some());
    s.presenter_closed_by_user();
    assert!(s.presenter.is_none() && !s.presenter_webview_host.is_attached());
}

#[test]
fn settings_use_one_top_tab_bar_at_both_widths() {
    for size in [(1280.0, 800.0), (390.0, 844.0)] {
        let mut s = AppState::default_demo();
        s.screen = DesktopScreen::Settings;
        s.settings_section = SettingsSection::Instances;
        let mut rt = Runtime::new(s, crate::ui::view, size, Env::new(false, 2.0));
        rt.frame(0.0);
        let tabs: Vec<(f32, f32)> = [
            "nav-settings-instances",
            "nav-settings-ai-apps",
            "nav-settings-folders",
            "nav-settings-startup",
        ]
        .iter()
        .map(|key| rt.find(key).unwrap_or_else(|| panic!("{key}")))
        .collect();
        assert!(
            tabs.windows(2).all(|w| w[0].1 == w[1].1),
            "one row: {tabs:?}"
        );
        assert!(
            tabs.windows(2).all(|w| w[0].0 < w[1].0),
            "in order: {tabs:?}"
        );
        assert!(rt.find("settings-back-workspace").is_some());
        let content = rt.find("settings-instances-section").unwrap();
        assert!(content.1 > tabs[0].1, "content sits below the tabs");
    }
}

#[test]
fn quit_anyway_really_quits_with_folders_pending() {
    let mut s = AppState::default_demo();
    s.screen = DesktopScreen::Workspace;
    s.quit_prompt = Some((crate::state::QuitPromptKind::QuitApp, s.all_dirty_tabs()));
    assert!(s.pending_folder_changes() > 0);
    let mut rt = Runtime::new(s, crate::ui::view, (1280.0, 800.0), Env::new(false, 1.0));
    rt.frame(0.0);
    rt.click("quit-guard-discard");
    assert!(
        rt.state.quit_cleared,
        "the consent reaches the quit request"
    );
    rt.update(|s: &mut AppState, tx: &mut Tx| {
        let answer = crate::desktop::on_quit_request(s, rune::QuitReason::User, tx);
        assert!(matches!(answer, rune::QuitResponse::Quit));
    });
}

/// Live proof against a disposable local instance:
/// `OA_LIVE_ORIGIN=http://localhost:PORT OA_LIVE_TOKEN=... cargo test live_upload -- --ignored --nocapture`
#[test]
#[ignore = "needs a running local instance and a token for it"]
fn live_upload_against_a_real_instance() {
    let origin = std::env::var("OA_LIVE_ORIGIN").unwrap();
    let token = SessionSecret::new(std::env::var("OA_LIVE_TOKEN").unwrap()).unwrap();
    let tmp = TempDir::new();
    let (mut engine, id, root) = folder(&tmp, &origin);
    write(&root, "page.html", "<p>page</p>");
    write(&root, "data.csv", "a,b\n1,2\n");
    write(&root, "large.md", &"word ".repeat(40_000));
    fs::write(root.join("dot.png"), PNG).unwrap();
    fs::write(root.join("doc.pdf"), b"%PDF-1.4\n%%EOF\n").unwrap();
    let run = |engine: &mut FolderSyncEngine, step: &str| {
        engine.rescan(&id);
        let result = engine.sync_now_with(&id, Some(token.clone()), &uploader(), 1);
        let pending = engine.status(&id).unwrap().pending_changes;
        println!("LIVE {step}: {result:?}, pending {pending}");
        (result, pending)
    };
    assert_eq!(run(&mut engine, "create"), (Ok(()), 0));
    write(&root, "a.md", "# A edited");
    write(&root, "large.md", &"term ".repeat(40_000));
    fs::write(root.join("doc.pdf"), b"%PDF-1.4\n% two\n%%EOF\n").unwrap();
    assert_eq!(run(&mut engine, "update"), (Ok(()), 0));
    fs::rename(root.join("page.html"), root.join("renamed.html")).unwrap();
    fs::remove_file(root.join("data.csv")).unwrap();
    assert_eq!(run(&mut engine, "rename+delete"), (Ok(()), 0));

    let bad = SessionSecret::new("oa_not_a_token").unwrap();
    write(&root, "a.md", "# A once more");
    engine.rescan(&id);
    let refused = engine.sync_now_with(&id, Some(bad), &uploader(), 2);
    println!("LIVE bad token: {refused:?}");
    assert_eq!(refused.unwrap_err(), UploadError::AuthRequired.message());
}

const PNG: &[u8] = &[
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0,
    1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 10, 0x49, 0x44, 0x41, 0x54,
    0x78, 0x9c, 0x63, 0, 1, 0, 0, 5, 0, 1, 0x0d, 0x0a, 0x2d, 0xb4, 0, 0, 0, 0, 0x49, 0x45, 0x4e,
    0x44, 0xae, 0x42, 0x60, 0x82,
];

/// Writes the injected script out so it can be run in a real browser against the dashboard.
#[test]
#[ignore = "dev helper: set OA_SHIM_OUT"]
fn dump_shim() {
    let path = std::env::var("OA_SHIM_OUT").unwrap();
    fs::write(
        path,
        workspace_bridge_bootstrap_js("oaDesktopBridge").unwrap(),
    )
    .unwrap();
}

#[test]
fn presenter_accepts_the_url_the_dashboard_sends() {
    // Captured from the dashboard's Presenter view button with the shim injected.
    let page = "http://localhost:8951/a/hJeJQhCmccgpv65L";
    let sent = format!("{page}/v/1/presenter#session=4IIChNjJO5eEczlwG1wB1Q");
    let spec = crate::webview::PresenterWindowSpec::new(page, &sent, "http://localhost:8951", true);
    assert_eq!(spec.unwrap().url(), sent);
}
