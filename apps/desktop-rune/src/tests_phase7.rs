//! Phase 7: the live filesystem watcher, and pulling web changes with conflict copies.

use std::collections::BTreeMap;
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::credentials::SessionSecret;
use crate::folder_sync::{
    FolderSyncEngine, SyncState, classify_path, conflict_original, is_conflict_copy,
};
use crate::folder_watcher::{Debouncer, FolderWatcher, is_relevant};
use crate::folder_write::{conflict_copy_name, conflict_stamp, remove_unchanged, write_file};
use crate::state::AppState;
use crate::sync_transport::{FolderDone, FolderWorker, HttpsFolderUploader};
use crate::tests_phase6::{Seen, Server, TempDir, token, write};

const WAIT: Duration = Duration::from_secs(30);

#[derive(Clone)]
struct Page {
    title: String,
    format: &'static str,
    version: u64,
    body: String,
    entry: String,
    files: usize,
    listed: bool,
    trashed: bool,
}

type Pages = Arc<Mutex<BTreeMap<String, Page>>>;

fn page(title: &str, body: &str) -> Page {
    Page {
        title: title.into(),
        format: "markdown",
        version: 1,
        body: body.into(),
        entry: "index.md".into(),
        files: 1,
        listed: true,
        trashed: false,
    }
}

/// A stateful workspace serving the routes a sync uses, one page per listing request.
fn workspace() -> (Server, Pages) {
    let pages: Pages = Arc::default();
    let state = Arc::clone(&pages);
    let server = Server::start(move |r: &Seen| route(&mut state.lock().unwrap(), r));
    (server, pages)
}

fn route(pages: &mut BTreeMap<String, Page>, r: &Seen) -> (u16, String) {
    let (path, query) = r.path.split_once('?').unwrap_or((&r.path, ""));
    let param = |name: &str| {
        query
            .split('&')
            .find_map(|p| p.strip_prefix(name)?.strip_prefix('='))
    };
    let parts: Vec<&str> = path.trim_start_matches("/api/v1/").split('/').collect();
    let body = || serde_json::from_slice::<Value>(&r.body).unwrap();
    match (r.method.as_str(), parts.as_slice()) {
        ("POST", ["folders"]) => (201, r#"{"id":"fold1"}"#.into()),
        ("POST", ["artifacts"]) => {
            let sent = body();
            let id = format!("new{}", pages.len() + 1);
            let title = sent["title"].as_str().unwrap();
            pages.insert(id.clone(), page(title, sent["content"].as_str().unwrap()));
            (201, json!({"id": id, "version": 1}).to_string())
        }
        ("GET", ["artifacts"]) => {
            let listed: Vec<_> = pages
                .iter()
                .filter(|(_, p)| p.listed && !p.trashed)
                .collect();
            let at: usize = param("cursor").map_or(0, |c| c.parse().unwrap());
            let items: Vec<Value> = listed
                .iter()
                .skip(at)
                .take(1)
                .map(|(id, p)| {
                    json!({"id": id, "title": p.title, "format": p.format,
                           "currentVersion": p.version, "deletedAt": null})
                })
                .collect();
            let next = (at + 1 < listed.len()).then(|| (at + 1).to_string());
            (200, json!({"items": items, "nextCursor": next}).to_string())
        }
        ("GET", ["artifacts", id]) => match pages.get(*id) {
            Some(p) if !p.trashed => (200, json!({"id": id, "deletedAt": null}).to_string()),
            _ => (404, "{}".into()),
        },
        ("GET", ["artifacts", id, "versions"]) => {
            let p = &pages[*id];
            let files = vec![json!({}); p.files];
            (
                200,
                json!([{"version": p.version, "entry": p.entry, "files": files}]).to_string(),
            )
        }
        ("GET", ["artifacts", id, "versions", _, "files", ..]) => (200, pages[*id].body.clone()),
        ("POST", ["artifacts", id, "versions"]) => {
            let sent = body();
            let p = pages.get_mut(*id).unwrap();
            if sent["expectedVersion"].as_u64() != Some(p.version) {
                return (409, "{}".into());
            }
            p.version += 1;
            p.body = sent["content"].as_str().unwrap().into();
            (201, json!({"id": id, "version": p.version}).to_string())
        }
        ("DELETE", ["artifacts", id]) => {
            pages.get_mut(*id).unwrap().trashed = true;
            (204, String::new())
        }
        _ => (404, "{}".into()),
    }
}

struct Synced {
    server: Server,
    pages: Pages,
    tmp: TempDir,
    engine: FolderSyncEngine,
    id: String,
    root: PathBuf,
}

impl Synced {
    /// A folder whose `a.md` is already published as `new1`.
    fn new() -> Self {
        let (server, pages) = workspace();
        let tmp = TempDir::new();
        let root = tmp.sub("Notes");
        write(&root, "a.md", "# A");
        let mut engine = FolderSyncEngine::in_memory();
        let id = engine.add_folder(&root, &server.origin, "Notes").unwrap();
        let mut synced = Self {
            server,
            pages,
            tmp,
            engine,
            id,
            root,
        };
        synced.sync().unwrap();
        synced.server.seen.lock().unwrap().clear();
        synced
    }

    fn sync(&mut self) -> Result<(), String> {
        self.engine
            .sync_now_with(&self.id, token(), &HttpsFolderUploader::new(true), 1)
    }

    fn edit_web(&self, id: &str, body: &str) {
        let mut pages = self.pages.lock().unwrap();
        let p = pages.get_mut(id).unwrap();
        p.version += 1;
        p.body = body.into();
    }

    fn add_web(&self, id: &str, page: Page) {
        self.pages.lock().unwrap().insert(id.into(), page);
    }

    fn read(&self, rel: &str) -> Option<String> {
        fs::read_to_string(self.root.join(rel)).ok()
    }

    fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&self.root)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    fn status(&self) -> crate::folder_sync::FolderStatus {
        self.engine.status(&self.id).unwrap()
    }

    fn writes(&self) -> Vec<String> {
        let seen = self.server.seen.lock().unwrap();
        seen.iter()
            .filter(|r| r.method != "GET")
            .map(|r| format!("{} {}", r.method, r.path))
            .collect()
    }
}

#[test]
fn pulls_new_and_updated_pages_and_stays_in_step() {
    let mut s = Synced::new();
    s.add_web("w1", page("From web", "new"));
    s.add_web("w2", page("notes.md", "also new"));
    s.edit_web("new1", "# A from the web");
    s.sync().unwrap();
    assert_eq!(s.read("a.md").as_deref(), Some("# A from the web"));
    assert_eq!(s.read("From web.md").as_deref(), Some("new"));
    assert_eq!(s.read("notes.md").as_deref(), Some("also new"));
    assert_eq!(
        s.names(),
        ["From web.md", "a.md", "notes.md"],
        "no temp files"
    );
    assert_eq!(s.status().pending_changes, 0);
    assert!(s.writes().is_empty(), "{:?}", s.writes());

    // Nothing changed: the listing only, no downloads.
    s.server.seen.lock().unwrap().clear();
    s.sync().unwrap();
    let seen = s.server.seen.lock().unwrap();
    assert!(
        seen.iter()
            .all(|r| r.path.starts_with("/api/v1/artifacts?"))
    );
}

#[test]
fn a_change_on_both_sides_keeps_the_local_file_and_saves_a_copy() {
    let mut s = Synced::new();
    write(&s.root, "a.md", "mine");
    s.edit_web("new1", "theirs");
    let err = s.sync().unwrap_err();
    assert!(
        err.contains("a.md") && err.contains("conflict copy"),
        "{err}"
    );
    assert_eq!(s.read("a.md").as_deref(), Some("mine"));
    let copy = s.names().into_iter().find(|n| is_conflict_copy(n)).unwrap();
    assert_eq!(conflict_original(&copy).as_deref(), Some("a.md"));
    assert_eq!(s.read(&copy).as_deref(), Some("theirs"));
    let status = s.status();
    assert_eq!((status.conflict_count, status.pending_changes), (1, 1));
    assert!(matches!(status.state, SyncState::Error(_)));
    assert!(s.writes().is_empty(), "nothing is overwritten on the web");

    // Held on every later sync, with no second copy.
    assert!(s.sync().is_err());
    assert_eq!(s.names().len(), 2);
    assert!(s.writes().is_empty());

    // Deleting the copy resolves it: the local file is published over the version it saw.
    fs::remove_file(s.root.join(&copy)).unwrap();
    s.sync().unwrap();
    assert_eq!(s.writes(), ["POST /api/v1/artifacts/new1/versions"]);
    assert_eq!(s.pages.lock().unwrap()["new1"].body, "mine");
    assert_eq!(s.status().pending_changes, 0);
}

#[test]
fn an_untracked_local_file_is_not_overwritten_by_a_page_of_the_same_name() {
    let mut s = Synced::new();
    write(&s.root, "b.md", "local only");
    s.add_web("w1", page("b", "web"));
    assert!(s.sync().is_err());
    assert_eq!(s.read("b.md").as_deref(), Some("local only"));
    assert_eq!(s.status().conflict_count, 1);
    assert!(s.writes().is_empty());
}

#[test]
fn hostile_titles_and_entries_write_nothing() {
    let mut s = Synced::new();
    for (i, title) in [
        "../escape.md",
        "foo\\bar.md",
        ".env",
        "/abs.md",
        "x/../../y.md",
        "CON.md",
    ]
    .iter()
    .enumerate()
    {
        s.add_web(&format!("w{i}"), page(title, "bad"));
    }
    s.add_web(
        "w8",
        Page {
            format: "doc",
            ..page("live doc", "d")
        },
    );
    s.add_web(
        "w9",
        Page {
            files: 2,
            format: "html",
            ..page("site.html", "h")
        },
    );
    s.sync().unwrap();
    assert_eq!(s.names(), ["a.md"]);
    assert!(!s.tmp.0.join("escape.md").exists() && !s.tmp.0.join("y.md").exists());

    s.add_web(
        "z1",
        Page {
            entry: "../../../me".into(),
            ..page("c", "c")
        },
    );
    assert!(s.sync().is_err());
    assert_eq!(s.names(), ["a.md"]);
    let seen = s.server.seen.lock().unwrap();
    assert!(seen.iter().all(|r| !r.path.ends_with("/me")));
}

#[test]
fn an_invalid_page_id_stops_the_pull_before_it_reaches_a_path() {
    let mut s = Synced::new();
    s.add_web("../../me", page("evil", "bad"));
    write(&s.root, "a.md", "edit");
    assert!(s.sync().is_err());
    assert_eq!(s.names(), ["a.md"]);
    let seen = s.server.seen.lock().unwrap();
    assert!(seen.iter().all(|r| r.path.starts_with("/api/v1/artifacts")));
    assert!(seen.iter().all(|r| !r.path.contains("..")));
}

#[cfg(unix)]
#[test]
fn a_symlink_is_never_written_through() {
    let mut s = Synced::new();
    let outside = s.tmp.sub("outside");
    write(&outside, "target.md", "keep");
    std::os::unix::fs::symlink(&outside, s.root.join("linked")).unwrap();
    std::os::unix::fs::symlink(outside.join("target.md"), s.root.join("t.md")).unwrap();
    s.add_web("w1", page("linked/x.md", "bad"));
    s.add_web("w2", page("t.md", "bad"));
    assert!(s.sync().is_err());
    assert_eq!(
        fs::read_to_string(outside.join("target.md")).unwrap(),
        "keep"
    );
    assert!(!outside.join("x.md").exists());

    assert!(!write_file(&s.root, "linked/y.md", b"y", None));
    assert!(!write_file(&s.root, "t.md", b"y", None));
    assert!(!remove_unchanged(&s.root, "linked/target.md", "0"));
}

#[test]
fn writes_refuse_a_file_that_changed_underneath() {
    let tmp = TempDir::new();
    write(&tmp.0, "a.md", "now");
    assert!(!write_file(&tmp.0, "a.md", b"x", None));
    assert!(!write_file(&tmp.0, "a.md", b"x", Some("stale")));
    assert!(!remove_unchanged(&tmp.0, "a.md", "stale"));
    assert_eq!(fs::read_to_string(tmp.0.join("a.md")).unwrap(), "now");
    assert!(write_file(&tmp.0, "deep/er/b.md", b"x", None));
    assert_eq!(fs::read_dir(tmp.0.join("deep/er")).unwrap().count(), 1);
}

#[test]
fn a_trashed_page_removes_only_an_unedited_file() {
    let mut s = Synced::new();
    s.pages.lock().unwrap().get_mut("new1").unwrap().trashed = true;
    s.sync().unwrap();
    assert_eq!(s.read("a.md"), None);
    assert_eq!(s.status().pending_changes, 0);
    assert!(s.writes().is_empty());

    let mut s = Synced::new();
    write(&s.root, "a.md", "edited");
    s.pages.lock().unwrap().get_mut("new1").unwrap().trashed = true;
    s.sync().unwrap();
    assert_eq!(s.read("a.md").as_deref(), Some("edited"));
    assert_eq!(s.writes(), ["POST /api/v1/artifacts"], "published again");
}

#[test]
fn a_moved_page_and_a_mass_removal_keep_the_files() {
    let mut s = Synced::new();
    s.pages.lock().unwrap().get_mut("new1").unwrap().listed = false;
    s.sync().unwrap();
    assert_eq!(s.read("a.md").as_deref(), Some("# A"));

    write(&s.root, "b.md", "b");
    s.sync().unwrap();
    for p in s.pages.lock().unwrap().values_mut() {
        p.trashed = true;
    }
    assert!(s.sync().unwrap_err().contains("kept"));
    assert_eq!(s.names(), ["a.md", "b.md"]);
}

#[test]
fn redirects_errors_and_a_dead_server_change_nothing() {
    for (status, state_is_offline) in [(307, false), (503, true), (500, true)] {
        let mut s = Synced::new();
        // The same registry, now answered by a failing instance.
        let failing = Server::start(move |_| (status, "{}".into()));
        let mut engine = FolderSyncEngine::in_memory();
        let id = engine
            .add_folder(&s.root, &failing.origin, "Notes")
            .unwrap();
        s.engine = engine;
        s.id = id;
        // A published folder, so the pull is the first request.
        let mut job = s.engine.begin_sync(&s.id, token()).unwrap();
        job.set_remote_folder("fold1");
        let done = job.run(&HttpsFolderUploader::new(true));
        assert!(s.engine.finish_sync(done, 1).is_err(), "{status}");
        assert_eq!(s.read("a.md").as_deref(), Some("# A"));
        assert_eq!(s.status().state == SyncState::Offline, state_is_offline);
        assert_eq!(s.status().pending_changes, 1);
        let requests = failing.seen.lock().unwrap().len();
        assert!(requests >= 1);
        if status != 307 {
            assert_eq!(requests, 1, "no upload after an unreachable pull");
        }
    }

    let mut s = Synced::new();
    let dead = {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port())
    };
    let mut engine = FolderSyncEngine::in_memory();
    s.id = engine.add_folder(&s.root, &dead, "Notes").unwrap();
    s.engine = engine;
    assert!(s.sync().is_err());
    assert_eq!(s.status().state, SyncState::Offline);
}

#[test]
fn conflict_names_match_the_electron_shape() {
    assert_eq!(conflict_stamp(0), "1970-01-01 00-00");
    // 2028-02-29T18:30:59Z
    assert_eq!(conflict_stamp(1_835_461_859_000), "2028-02-29 18-30");
    let name = conflict_copy_name("finance/Budget.pdf", "2026-12-10 18-30", 1);
    assert_eq!(name, "finance/Budget (conflict 2026-12-10 18-30).pdf");
    assert!(is_conflict_copy(&name));
    assert_eq!(
        conflict_original(&name).as_deref(),
        Some("finance/Budget.pdf")
    );
    let second = conflict_copy_name("Makefile.txt", "s", 2);
    assert_eq!(second, "Makefile (conflict s) (2).txt");
    assert_eq!(conflict_original(&second).as_deref(), Some("Makefile.txt"));
    let long = conflict_copy_name(&format!("{}.md", "é".repeat(200)), "s", 1);
    assert!(long.len() <= 255 && is_conflict_copy(&long));
}

#[test]
fn the_debouncer_coalesces_a_burst_and_never_starves() {
    let (quiet, max) = (Duration::from_millis(100), Duration::from_millis(500));
    let start = Instant::now();
    let at = |ms| start + Duration::from_millis(ms);
    let mut d = Debouncer::new(quiet, max);
    assert_eq!(d.next_deadline(), None);
    d.push("a", at(0));
    d.push("a", at(50));
    assert!(d.take_due(at(149)).is_empty());
    assert_eq!(d.take_due(at(150)), ["a"]);
    assert_eq!(d.next_deadline(), None);
    for ms in (0..1000).step_by(50) {
        d.push("b", at(ms));
    }
    d.push("c", at(0));
    assert_eq!(d.next_deadline(), Some(at(100)));
    d.forget(|id| id != "c");
    assert_eq!(
        d.next_deadline(),
        Some(at(500)),
        "capped despite the writes"
    );
}

#[test]
fn dot_dependency_and_temp_paths_are_ignored() {
    let root = Path::new("/r");
    for ignored in [
        "/r/.git/index",
        "/r/a/node_modules/x.js",
        "/r/.env",
        "/r/.oa-tmp-1f",
        "/r/a.swp",
        "/r/~$d.docx",
        "/elsewhere/a.md",
    ] {
        assert!(!is_relevant(root, Path::new(ignored)), "{ignored}");
    }
    for seen in ["/r/a.md", "/r/sub", "/r/a (conflict s).md"] {
        assert!(is_relevant(root, Path::new(seen)), "{seen}");
    }
}

#[test]
fn the_root_itself_only_matters_once_it_is_gone() {
    let tmp = TempDir::new();
    let root = tmp.sub("a");
    assert!(!is_relevant(&root, &root));
    fs::remove_dir(&root).unwrap();
    assert!(is_relevant(&root, &root));
}

#[test]
fn limits_apply_to_paths_and_written_bytes() {
    let tmp = TempDir::new();
    let deep = format!("{}a.md", "d/".repeat(16));
    let long = format!("{}.md", "n".repeat(253));
    for rel in [deep.as_str(), long.as_str(), &"abc/".repeat(300)] {
        assert!(classify_path(rel).is_err(), "{rel}");
        assert!(!write_file(&tmp.0, rel, b"x", None));
    }
    assert!(!write_file(
        &tmp.0,
        "big.md",
        &vec![b'x'; 2 * 1024 * 1024 + 1],
        None
    ));
    assert_eq!(fs::read_dir(&tmp.0).unwrap().count(), 0);
    assert_eq!(
        conflict_original("A (Conflict s).md").as_deref(),
        Some("A.md")
    );
}

#[test]
fn one_oversized_page_does_not_stop_the_others() {
    let mut s = Synced::new();
    s.add_web("w1", page("big", &"x".repeat(2 * 1024 * 1024 + 1)));
    s.add_web("w2", page("small", "ok"));
    assert!(s.sync().unwrap_err().contains("too large"));
    assert_eq!(s.read("small.md").as_deref(), Some("ok"));
    assert_eq!(s.read("big.md"), None);
    assert!(matches!(s.status().state, SyncState::Error(_)));
    // A later clean scan does not hide a problem that is only on the web.
    s.engine.rescan(&s.id);
    assert!(matches!(s.status().state, SyncState::Error(_)));
}

#[test]
fn a_percent_sign_in_a_file_name_is_downloaded_encoded() {
    let mut s = Synced::new();
    let named = Page {
        entry: "50%.md".into(),
        ..page("50%.md", "half")
    };
    s.add_web("w1", named);
    s.sync().unwrap();
    assert_eq!(s.read("50%.md").as_deref(), Some("half"));
    let seen = s.server.seen.lock().unwrap();
    assert!(seen.iter().any(|r| r.path.ends_with("/files/50%25.md")));
}

fn watcher() -> (FolderWatcher, mpsc::Receiver<String>) {
    let (tx, rx) = mpsc::channel();
    let watcher = FolderWatcher::spawn(move |id| {
        let _ = tx.send(id);
    })
    .unwrap();
    (watcher, rx)
}

fn roots(list: &[(&str, &Path)]) -> Vec<(String, PathBuf)> {
    list.iter()
        .map(|(id, root)| ((*id).to_owned(), root.to_path_buf()))
        .collect()
}

/// Waits for `id`, skipping repeats of earlier reports named in `late`.
fn expect(rx: &mpsc::Receiver<String>, id: &str, late: &str) {
    loop {
        let got = rx.recv_timeout(WAIT).unwrap();
        if got != late {
            assert_eq!(got, id);
            return;
        }
    }
}

#[test]
fn the_watcher_reports_creates_edits_and_deletes() {
    let tmp = TempDir::new();
    let a = tmp.sub("a");
    let (watcher, rx) = watcher();
    assert_eq!(watcher.watch_and_wait(roots(&[("a", &a)]), WAIT), Some(1));
    write(&a, "x.md", "1");
    expect(&rx, "a", "");
    write(&a, "x.md", "2");
    expect(&rx, "a", "");
    fs::remove_file(a.join("x.md")).unwrap();
    expect(&rx, "a", "");
}

#[test]
fn the_watcher_skips_ignored_files_and_stops_on_unwatch_and_drop() {
    let tmp = TempDir::new();
    let (a, b) = (tmp.sub("a"), tmp.sub("b"));
    let (watcher, rx) = watcher();
    let both = roots(&[("a", &a), ("b", &b)]);
    assert_eq!(watcher.watch_and_wait(both, WAIT), Some(2));
    // Ignored writes to `a`, then a real one to `b`: the first report must be `b`.
    write(&a, ".env", "s");
    write(&a, ".oa-tmp-1", "s");
    write(&a, "node_modules/p/i.js", "s");
    write(&b, "y.md", "1");
    expect(&rx, "b", "");

    assert_eq!(watcher.watch_and_wait(roots(&[("b", &b)]), WAIT), Some(1));
    write(&a, "x.md", "1");
    write(&b, "y.md", "2");
    expect(&rx, "b", "");

    drop(watcher);
    // The thread and its sender are gone.
    while rx.recv_timeout(WAIT).is_ok() {}
    assert_eq!(rx.try_recv(), Err(mpsc::TryRecvError::Disconnected));
}

#[test]
fn a_disk_change_rescans_and_paused_or_removed_folders_are_not_watched() {
    let tmp = TempDir::new();
    let root = tmp.sub("Notes");
    let mut s = AppState::default_demo();
    s.load_synced_folders(FolderSyncEngine::in_memory());
    let (done_tx, done_rx) = mpsc::channel();
    s.folder_worker = FolderWorker::spawn(Arc::new(HttpsFolderUploader::new(true)), move |done| {
        let _ = done_tx.send(done);
    });
    let (watch, changed) = watcher();
    s.folder_watcher = Some(watch);
    s.add_synced_folder(&root);
    let pump = |s: &mut AppState, rx: &mpsc::Receiver<FolderDone>| {
        s.apply_folder_done(rx.recv_timeout(WAIT).unwrap(), None);
    };
    pump(&mut s, &done_rx);
    let id = s.folders[0].folder_id.clone();
    let sync_watch = |s: &AppState| {
        let watcher = s.folder_watcher.as_ref().unwrap();
        watcher.watch_and_wait(s.watched_folders(), WAIT)
    };
    assert_eq!(sync_watch(&s), Some(1));
    write(&root, "a.md", "# A");
    let reported = changed.recv_timeout(WAIT).unwrap();
    s.folder_changed_on_disk(&reported);
    pump(&mut s, &done_rx);
    assert_eq!(s.pending_folder_changes(), 1);

    s.set_folder_paused(&id, true);
    assert_eq!(sync_watch(&s), Some(0));
    s.set_folder_paused(&id, false);
    assert_eq!(sync_watch(&s), Some(1));
    s.remove_folder(&id);
    assert_eq!(sync_watch(&s), Some(0));
}

/// Live proof against a disposable local instance:
/// `OA_LIVE_ORIGIN=http://localhost:PORT OA_LIVE_TOKEN=... cargo test live_pull -- --ignored --nocapture`
#[test]
#[ignore = "needs a running local instance and a token for it"]
fn live_pull_against_a_real_instance() {
    let origin = std::env::var("OA_LIVE_ORIGIN").unwrap();
    let token = SessionSecret::new(std::env::var("OA_LIVE_TOKEN").unwrap()).unwrap();
    let uploader = HttpsFolderUploader::new(true);
    let tmp = TempDir::new();
    let root = tmp.sub(&format!("live-{}", crate::instances::now_millis()));
    write(&root, "a.md", "# A");
    let data = tmp.sub("data");
    let mut engine = FolderSyncEngine::open(&data);
    let id = engine
        .add_folder(&root, &origin, root.file_name().unwrap().to_str().unwrap())
        .unwrap();
    let run = |engine: &mut FolderSyncEngine, step: &str| {
        engine.rescan(&id);
        let result = engine.sync_now_with(&id, Some(token.clone()), &uploader, 1);
        let status = engine.status(&id).unwrap();
        println!(
            "LIVE {step}: {result:?}, pending {}, conflicts {}",
            status.pending_changes, status.conflict_count
        );
        result
    };
    run(&mut engine, "push").unwrap();
    let record = engine.records().next().unwrap().clone();
    let folder_id = record.remote_folder_id.clone().unwrap();
    let artifact = record.remote_files["a.md"].artifact_id.clone();

    // Edits made through the API, as the web would.
    let api = |path: &str, body: Value| {
        let client = crate::auth::tls_http_client(rune_http::ClientConfig::new());
        let request = rune_http::Request::new(rune_http::Method::Post, format!("{origin}{path}"))
            .header(
                "Authorization",
                format!("Bearer {}", token.expose()).as_str(),
            )
            .header("Content-Type", "application/json")
            .body(body.to_string().into_bytes());
        let response = client.send(&request).unwrap();
        println!("LIVE api POST {path}: {}", response.status());
        assert!(response.status() < 300);
    };
    let publish = |version: u64, content: &str| {
        api(
            &format!("/api/v1/artifacts/{artifact}/versions"),
            json!({"expectedVersion": version, "format": "markdown", "content": content}),
        );
    };

    publish(1, "# A from the web");
    api(
        "/api/v1/artifacts",
        json!({"title": "web page", "format": "markdown", "content": "made on the web",
               "folderId": folder_id, "visibility": "private"}),
    );
    run(&mut engine, "pull update and new").unwrap();
    assert_eq!(
        fs::read_to_string(root.join("a.md")).unwrap(),
        "# A from the web"
    );
    assert_eq!(
        fs::read_to_string(root.join("web page.md")).unwrap(),
        "made on the web"
    );

    write(&root, "a.md", "# mine");
    publish(2, "# theirs");
    run(&mut engine, "conflict").unwrap_err();
    assert_eq!(fs::read_to_string(root.join("a.md")).unwrap(), "# mine");
    let copy = fs::read_dir(&root)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .find(|n| is_conflict_copy(n))
        .unwrap();
    println!("LIVE conflict copy: {copy}");
    assert_eq!(fs::read_to_string(root.join(&copy)).unwrap(), "# theirs");

    fs::remove_file(root.join(&copy)).unwrap();
    run(&mut engine, "resolve").unwrap();
    assert_eq!(engine.status(&id).unwrap().pending_changes, 0);
}
