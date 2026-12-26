//! Phase 8: pulling live Docs and multi-file bundles, and the background remote poll.

use std::collections::BTreeMap;
use std::fs;
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::folder_poller::{FolderPoller, PollSchedule, Reach};
use crate::folder_sync::{FolderStatus, FolderSyncEngine, SyncState, is_conflict_copy};
use crate::instances::InstanceConnectionStatus;
use crate::origins::NormalizeOriginOptions;
use crate::state::AppState;
use crate::sync_transport::{FolderDone, FolderWorker, HttpsFolderUploader};
use crate::tests_phase6::{Seen, Server, TempDir, token, write};

#[derive(Clone)]
struct Page {
    title: String,
    format: &'static str,
    version: u64,
    entry: String,
    files: BTreeMap<String, String>,
    /// Declared sizes that differ from the body's length.
    sizes: BTreeMap<String, u64>,
    trashed: bool,
}

type Pages = Arc<Mutex<BTreeMap<String, Page>>>;

fn files(list: &[(&str, &str)]) -> BTreeMap<String, String> {
    list.iter()
        .map(|(path, body)| ((*path).to_owned(), (*body).to_owned()))
        .collect()
}

fn bundle(title: &str, list: &[(&str, &str)]) -> Page {
    Page {
        title: title.into(),
        format: "html",
        version: 1,
        entry: "index.html".into(),
        files: files(list),
        sizes: BTreeMap::new(),
        trashed: false,
    }
}

/// A live Doc's version also stores its HTML, JSON and Yjs state.
fn doc(title: &str, markdown: &str) -> Page {
    Page {
        format: "doc",
        entry: "doc.md".into(),
        files: files(&[
            ("doc.md", markdown),
            ("doc.json", "{}"),
            ("doc.yjs", "y"),
            ("index.html", "<p>x</p>"),
        ]),
        ..bundle(title, &[])
    }
}

fn decode(segment: &str) -> String {
    url::form_urlencoded::parse(format!("k={}", segment.replace('+', "%2B")).as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default()
}

fn route(pages: &mut BTreeMap<String, Page>, r: &Seen) -> (u16, String) {
    let path = r.path.split('?').next().unwrap_or("");
    let parts: Vec<&str> = path.trim_start_matches("/api/v1/").split('/').collect();
    match (r.method.as_str(), parts.as_slice()) {
        ("POST", ["folders"]) => (201, r#"{"id":"fold1"}"#.into()),
        ("POST", ["artifacts"]) => {
            let sent: Value = serde_json::from_slice(&r.body).unwrap();
            let page = Page {
                format: "markdown",
                entry: "index.md".into(),
                files: files(&[("index.md", sent["content"].as_str().unwrap())]),
                ..bundle(sent["title"].as_str().unwrap(), &[])
            };
            pages.insert("mine1".into(), page);
            (201, r#"{"id":"mine1","version":1}"#.into())
        }
        ("GET", ["artifacts"]) => {
            let items: Vec<Value> = pages
                .iter()
                .filter(|(_, p)| !p.trashed)
                .map(|(id, p)| {
                    json!({"id": id, "title": p.title, "format": p.format,
                           "currentVersion": p.version, "deletedAt": null})
                })
                .collect();
            (200, json!({"items": items, "nextCursor": null}).to_string())
        }
        ("GET", ["artifacts", id]) => match pages.get(*id) {
            Some(p) if !p.trashed => (200, json!({"id": id, "deletedAt": null}).to_string()),
            _ => (404, "{}".into()),
        },
        ("GET", ["artifacts", id, "versions"]) => {
            let p = &pages[*id];
            let list: Vec<Value> = p
                .files
                .iter()
                .map(|(path, body)| {
                    let size = p.sizes.get(path).copied().unwrap_or(body.len() as u64);
                    json!({"path": path, "size": size, "contentType": "text/plain"})
                })
                .collect();
            let version = json!({"version": p.version, "entry": p.entry, "files": list});
            (200, json!([version]).to_string())
        }
        ("GET", ["artifacts", id, "versions", _, "files", rest @ ..]) => {
            let name: Vec<String> = rest.iter().map(|s| decode(s)).collect();
            match pages[*id].files.get(&name.join("/")) {
                Some(body) => (200, body.clone()),
                None => (404, "{}".into()),
            }
        }
        ("POST", ["artifacts", id, "versions"]) => match pages.get(*id) {
            Some(p) if p.format == "doc" => (
                400,
                r#"{"error":{"code":"use_edit_doc","message":"x"}}"#.into(),
            ),
            _ => (201, r#"{"version":9}"#.into()),
        },
        ("DELETE", ["artifacts", _]) => (204, String::new()),
        _ => (404, "{}".into()),
    }
}

struct Synced {
    server: Server,
    pages: Pages,
    tmp: TempDir,
    engine: FolderSyncEngine,
    uploader: HttpsFolderUploader,
    id: String,
    root: PathBuf,
}

impl Synced {
    /// A folder whose `a.md` is already published.
    fn new() -> Self {
        let pages: Pages = Arc::default();
        let state = Arc::clone(&pages);
        let server = Server::start(move |r: &Seen| route(&mut state.lock().unwrap(), r));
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
            uploader: HttpsFolderUploader::new(true),
            id,
            root,
        };
        synced.sync().unwrap();
        synced.server.seen.lock().unwrap().clear();
        synced
    }

    fn sync(&mut self) -> Result<(), String> {
        self.engine
            .sync_now_with(&self.id, token(), &self.uploader, 1)
    }

    fn put(&self, id: &str, page: Page) {
        self.pages.lock().unwrap().insert(id.into(), page);
    }

    fn edit(&self, id: &str, path: &str, body: &str) {
        let mut pages = self.pages.lock().unwrap();
        let p = pages.get_mut(id).unwrap();
        p.version += 1;
        p.files.insert(path.into(), body.into());
    }

    fn read(&self, rel: &str) -> Option<String> {
        fs::read_to_string(self.root.join(rel)).ok()
    }

    fn names(&self, dir: &str) -> Vec<String> {
        let Ok(entries) = fs::read_dir(self.root.join(dir)) else {
            return Vec::new();
        };
        let mut names: Vec<String> = entries
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    fn status(&self) -> FolderStatus {
        self.engine.status(&self.id).unwrap()
    }

    fn requests(&self) -> Vec<String> {
        let seen = self.server.seen.lock().unwrap();
        seen.iter()
            .map(|r| format!("{} {}", r.method, r.path))
            .collect()
    }

    fn writes(&self) -> Vec<String> {
        let mut all = self.requests();
        all.retain(|line| !line.starts_with("GET "));
        all
    }
}

#[test]
fn a_live_doc_is_pulled_as_markdown_and_updated() {
    let mut s = Synced::new();
    s.put("d1", doc("Plan", "# Plan\n\nv1"));
    s.sync().unwrap();
    assert_eq!(s.read("Plan.md").as_deref(), Some("# Plan\n\nv1"));
    assert!(
        s.requests()
            .iter()
            .any(|r| r.ends_with("/d1/versions/1/files/doc.md"))
    );
    assert_eq!(s.status().pending_changes, 0);

    s.edit("d1", "doc.md", "# Plan\n\nv2");
    s.sync().unwrap();
    assert_eq!(s.read("Plan.md").as_deref(), Some("# Plan\n\nv2"));
    assert!(s.writes().is_empty(), "{:?}", s.writes());
}

#[test]
fn a_doc_changed_on_both_sides_keeps_the_local_edit_and_a_local_edit_is_never_published() {
    let mut s = Synced::new();
    s.put("d1", doc("Plan", "v1"));
    s.sync().unwrap();

    // Only here: nothing is sent, not even the upload a large file would start.
    s.server.seen.lock().unwrap().clear();
    write(&s.root, "Plan.md", &"x".repeat(200 * 1024));
    let err = s.sync().unwrap_err();
    assert!(err.contains("live Doc"), "{err}");
    assert!(s.writes().is_empty(), "{:?}", s.writes());
    write(&s.root, "Plan.md", "mine");
    assert_eq!(s.read("Plan.md").as_deref(), Some("mine"));
    assert_eq!(s.status().pending_changes, 1);

    s.edit("d1", "doc.md", "theirs");
    let err = s.sync().unwrap_err();
    assert!(err.contains("conflict copy"), "{err}");
    assert_eq!(s.read("Plan.md").as_deref(), Some("mine"));
    let copy = s
        .names("")
        .into_iter()
        .find(|n| is_conflict_copy(n))
        .unwrap();
    assert_eq!(s.read(&copy).as_deref(), Some("theirs"));
}

/// A new version whose file content did not change is not a change on the web.
#[test]
fn a_local_edit_is_not_a_conflict_when_the_web_content_is_unchanged() {
    let mut s = Synced::new();
    s.put(
        "b1",
        bundle("site", &[("index.html", "<h1/>"), ("data.json", "1")]),
    );
    s.sync().unwrap();
    write(&s.root, "site/data.json", "mine");
    s.edit("b1", "index.html", "<h2/>");
    let err = s.sync().unwrap_err();
    assert!(err.contains("multi-file"), "{err}");
    assert_eq!(s.names("site"), ["data.json", "index.html"], "no copy");
    assert_eq!(s.read("site/data.json").as_deref(), Some("mine"));
    assert_eq!(s.read("site/index.html").as_deref(), Some("<h2/>"));
}

#[test]
fn a_bundle_is_pulled_into_its_own_directory_and_never_pushed_back() {
    let mut s = Synced::new();
    s.put(
        "b1",
        bundle(
            "Dash.html",
            &[
                ("index.html", "<h1/>"),
                ("assets/data.json", "{}"),
                ("50%.html", "half"),
            ],
        ),
    );
    s.sync().unwrap();
    assert_eq!(s.read("Dash/index.html").as_deref(), Some("<h1/>"));
    assert_eq!(s.read("Dash/assets/data.json").as_deref(), Some("{}"));
    assert_eq!(s.read("Dash/50%.html").as_deref(), Some("half"));
    assert!(
        s.requests()
            .iter()
            .any(|r| r.ends_with("/files/50%25.html"))
    );
    assert_eq!(s.status().pending_changes, 0);
    assert!(s.writes().is_empty(), "{:?}", s.writes());

    // Nothing changed: the listing only.
    s.server.seen.lock().unwrap().clear();
    s.sync().unwrap();
    assert_eq!(s.requests().len(), 1, "{:?}", s.requests());

    // An edit, a new file and a delete inside the bundle all stay here.
    write(&s.root, "Dash/index.html", "mine");
    write(&s.root, "Dash/new.md", "new");
    fs::remove_file(s.root.join("Dash/50%.html")).unwrap();
    let err = s.sync().unwrap_err();
    assert!(err.contains("multi-file"), "{err}");
    assert!(s.writes().is_empty(), "{:?}", s.writes());
    assert_eq!(s.status().pending_changes, 3);
}

#[test]
fn a_bundle_file_changed_on_both_sides_gets_a_conflict_copy() {
    let mut s = Synced::new();
    s.put(
        "b1",
        bundle("site", &[("index.html", "v1"), ("b.txt", "b")]),
    );
    s.sync().unwrap();
    write(&s.root, "site/index.html", "mine");
    s.edit("b1", "index.html", "theirs");
    assert!(s.sync().unwrap_err().contains("conflict copy"));
    assert_eq!(s.read("site/index.html").as_deref(), Some("mine"));
    let copy = s
        .names("site")
        .into_iter()
        .find(|n| is_conflict_copy(n))
        .unwrap();
    assert_eq!(s.read(&format!("site/{copy}")).as_deref(), Some("theirs"));
    assert!(s.writes().is_empty());
}

#[test]
fn files_dropped_from_a_bundle_and_a_trashed_bundle_remove_only_unedited_files() {
    let mut s = Synced::new();
    s.put(
        "b1",
        bundle(
            "site",
            &[("index.html", "i"), ("old.txt", "o"), ("k.txt", "k")],
        ),
    );
    s.sync().unwrap();
    {
        let mut pages = s.pages.lock().unwrap();
        let p = pages.get_mut("b1").unwrap();
        p.version += 1;
        p.files.remove("old.txt");
    }
    s.sync().unwrap();
    assert_eq!(s.names("site"), ["index.html", "k.txt"]);

    write(&s.root, "site/k.txt", "edited");
    s.pages.lock().unwrap().get_mut("b1").unwrap().trashed = true;
    s.sync().ok();
    assert_eq!(s.names("site"), ["k.txt"]);
    assert_eq!(s.read("site/k.txt").as_deref(), Some("edited"));
}

#[test]
fn a_hostile_bundle_writes_nothing_and_does_not_stop_the_others() {
    let huge = 26 * 1024 * 1024;
    let many: Vec<(String, String)> = (0..257).map(|i| (format!("{i}.txt"), "x".into())).collect();
    let mut big = bundle("big", &[("index.html", "i"), ("b.txt", "b")]);
    big.sizes.insert("b.txt".into(), huge);
    let mut many_page = bundle("many", &[]);
    many_page.files = many.into_iter().collect();
    for (title, page) in [
        (
            "up",
            bundle("up", &[("index.html", "i"), ("../escape.js", "e")]),
        ),
        (
            "win",
            bundle("win", &[("index.html", "i"), ("C:\\foo.txt", "e")]),
        ),
        (
            "abs",
            bundle("abs", &[("index.html", "i"), ("/abs.txt", "e")]),
        ),
        (
            "dos",
            bundle("dos", &[("index.html", "i"), ("CON.txt", "e")]),
        ),
        ("big", big),
        ("many", many_page),
        (
            "../out",
            bundle("../out", &[("index.html", "i"), ("b.txt", "b")]),
        ),
    ] {
        let mut s = Synced::new();
        s.put("b1", page);
        s.put("d1", doc("ok", "fine"));
        let result = s.sync();
        assert_eq!(s.names(""), ["a.md", "ok.md"], "{title}: {result:?}");
        assert!(!s.tmp.0.join("escape.js").exists());
        assert!(
            s.requests()
                .iter()
                .all(|r| !r.contains("/b1/versions/1/files")),
            "{title}"
        );
        if title != "../out" {
            assert!(result.is_err(), "{title}");
            assert!(matches!(s.status().state, SyncState::Error(_)), "{title}");
        }
    }
}

#[test]
fn a_bundle_whose_bytes_exceed_its_declared_sizes_is_refused() {
    let mut s = Synced::new();
    let body = "x".repeat(2 * 1024 * 1024 + 1);
    let mut page = bundle("lie", &[("index.html", "i"), ("n.md", &body)]);
    page.sizes.insert("n.md".into(), 1);
    s.put("b1", page);
    assert!(s.sync().is_err());
    assert_eq!(s.names(""), ["a.md"]);

    // A rejected version is not downloaded again.
    s.server.seen.lock().unwrap().clear();
    assert!(s.sync().is_err());
    assert_eq!(s.requests().len(), 1, "{:?}", s.requests());
}

#[test]
fn file_types_that_do_not_sync_are_left_out_of_a_bundle() {
    let mut s = Synced::new();
    s.put(
        "b1",
        bundle(
            "app",
            &[("index.html", "i"), ("app.js", "j"), (".env", "s")],
        ),
    );
    let err = s.sync().unwrap_err();
    assert!(err.contains("app.js") || err.contains(".env"), "{err}");
    assert_eq!(s.names("app"), ["index.html"]);
    s.sync().unwrap();
    assert!(s.writes().is_empty());
}

#[cfg(unix)]
#[test]
fn a_bundle_is_never_written_through_a_symlink() {
    let mut s = Synced::new();
    let outside = s.tmp.sub("outside");
    std::os::unix::fs::symlink(&outside, s.root.join("site")).unwrap();
    s.put(
        "b1",
        bundle("site", &[("index.html", "i"), ("sub/a.txt", "a")]),
    );
    s.sync().ok();
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
}

const WAIT: Duration = Duration::from_secs(30);
const HOUR: Duration = Duration::from_secs(3600);

fn slots(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(id, origin)| ((*id).to_owned(), (*origin).to_owned()))
        .collect()
}

#[test]
fn the_schedule_polls_backs_off_to_the_cap_and_recovers_per_origin() {
    let start = Instant::now();
    let at = |secs| start + Duration::from_secs(secs);
    let mut s = PollSchedule::new(Duration::from_secs(30), Duration::from_secs(300));
    assert_eq!(s.next_deadline(), None);
    s.set(slots(&[("a", "x"), ("b", "x"), ("c", "y")]), at(0));
    assert!(s.take_due(at(29)).is_empty());
    assert_eq!(s.take_due(at(30)), ["a", "b", "c"]);
    assert!(s.take_due(at(30)).is_empty(), "rescheduled, not repeated");

    for (failure, delay) in [60, 120, 240, 300, 300].into_iter().enumerate() {
        let now = 1000 * (failure as u64 + 1);
        s.finished("a", Reach::Unreachable, at(now));
        s.set(slots(&[("a", "x")]), at(now));
        assert_eq!(s.next_deadline(), Some(at(now + delay)), "{failure}");
    }

    s.set(slots(&[("a", "x"), ("b", "x"), ("c", "y")]), at(9000));
    s.take_due(at(10_000));
    s.finished("a", Reach::Unreachable, at(10_000));
    s.finished("c", Reach::Unreachable, at(10_000));
    // A sync that never touched the network says nothing about it.
    s.finished("b", Reach::Local, at(10_001));
    assert!(s.take_due(at(10_001)).is_empty());
    // One that did brings the others on that origin back at once, and no other origin's.
    s.finished("b", Reach::Reached, at(10_002));
    assert_eq!(s.take_due(at(10_002)), ["a"]);
}

#[test]
fn a_nudge_is_immediate_a_reset_is_not_and_a_removed_folder_is_never_due() {
    let start = Instant::now();
    let mut s = PollSchedule::new(HOUR, HOUR * 8);
    s.set(slots(&[("a", "x"), ("b", "x")]), start);
    s.finished("a", Reach::Unreachable, start);
    s.reset("a", start);
    assert_eq!(s.next_deadline(), Some(start + HOUR));
    s.nudge("a", start);
    s.nudge("unknown", start);
    assert_eq!(s.take_due(start), ["a"]);
    s.nudge("b", start);
    s.set(slots(&[("a", "x")]), start);
    assert!(s.take_due(start).is_empty());
}

fn poller(interval: Duration) -> (FolderPoller, Receiver<String>) {
    let (tx, rx) = mpsc::channel();
    let poller = FolderPoller::spawn(interval, interval * 2, move |id| {
        let _ = tx.send(id);
    })
    .unwrap();
    (poller, rx)
}

#[test]
fn the_poller_fires_on_its_interval_and_a_nudge_wakes_it() {
    let (quick, rx) = poller(Duration::from_millis(5));
    quick.set(slots(&[("a", "x")]));
    assert_eq!(rx.recv_timeout(WAIT).unwrap(), "a");
    assert_eq!(rx.recv_timeout(WAIT).unwrap(), "a");

    let (slow, rx) = poller(HOUR);
    slow.set(slots(&[("a", "x")]));
    slow.nudge("a");
    assert_eq!(rx.recv_timeout(WAIT).unwrap(), "a");
}

#[test]
fn dropping_a_waiting_poller_returns_at_once() {
    for folders in [slots(&[]), slots(&[("a", "x")])] {
        let (slow, rx) = poller(HOUR);
        slow.set(folders);
        let (done_tx, done_rx) = mpsc::channel();
        std::thread::spawn(move || {
            drop(slow);
            let _ = done_tx.send(());
        });
        done_rx.recv_timeout(WAIT).expect("drop joins");
        assert_eq!(rx.try_recv(), Err(mpsc::TryRecvError::Disconnected));
    }
}

#[test]
fn a_background_sync_is_quiet_never_overlaps_and_keeps_offline_shown() {
    let mut s = Synced::new();
    let job = s.engine.begin_background_sync(&s.id, token()).unwrap();
    assert_eq!(s.status().state, SyncState::Idle, "no spinner every poll");
    assert!(s.engine.begin_background_sync(&s.id, token()).is_err());
    assert!(s.engine.begin_sync(&s.id, token()).is_err());
    assert!(s.engine.promote(&s.id), "Sync now takes over");
    assert_eq!(s.status().state, SyncState::Syncing);
    let done = job.run(&s.uploader);
    s.engine.finish_sync(done, 2).unwrap();
    assert!(!s.engine.promote(&s.id));

    let dead = {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port())
    };
    let tmp = TempDir::new();
    let root = tmp.sub("Dead");
    write(&root, "a.md", "a");
    let mut engine = FolderSyncEngine::in_memory();
    let id = engine.add_folder(&root, &dead, "Dead").unwrap();
    assert!(engine.sync_now_with(&id, token(), &s.uploader, 1).is_err());
    let _job = engine.begin_background_sync(&id, token()).unwrap();
    assert_eq!(
        engine.status(&id).unwrap().state,
        SyncState::Syncing,
        "pending edits"
    );
}

struct App {
    s: AppState,
    done: Receiver<FolderDone>,
    due: Receiver<String>,
    pages: Pages,
    server: Server,
    root: PathBuf,
    id: String,
    down: Arc<AtomicBool>,
    _tmp: TempDir,
}

impl App {
    /// An app signed in to a loopback instance, with one published folder.
    fn new() -> Self {
        let pages: Pages = Arc::default();
        let state = Arc::clone(&pages);
        let down = Arc::new(AtomicBool::new(false));
        let failing = Arc::clone(&down);
        let server = Server::start(move |r: &Seen| {
            if failing.load(Ordering::Acquire) {
                (503, "{}".into())
            } else {
                route(&mut state.lock().unwrap(), r)
            }
        });
        let tmp = TempDir::new();
        let root = tmp.sub("Notes");
        write(&root, "a.md", "# A");
        let mut s = AppState::default_demo();
        s.allow_dev_http = true;
        let instance = s
            .registry
            .add_instance(
                &server.origin,
                Some("Local"),
                InstanceConnectionStatus::Connected,
                true,
                1,
                NormalizeOriginOptions {
                    allow_dev_http: true,
                },
            )
            .unwrap();
        s.credentials
            .write_session_token(&instance.instance_id, &token().unwrap())
            .unwrap();
        s.load_synced_folders(FolderSyncEngine::in_memory());
        let (done_tx, done) = mpsc::channel();
        s.folder_worker = FolderWorker::spawn(Arc::new(HttpsFolderUploader::new(true)), move |d| {
            let _ = done_tx.send(d);
        });
        let (due_tx, due) = mpsc::channel();
        s.folder_poller = FolderPoller::spawn(HOUR, HOUR, move |id| {
            let _ = due_tx.send(id);
        });
        s.add_synced_folder(&root);
        let id = s.folders.last().unwrap().folder_id.clone();
        let mut app = Self {
            s,
            done,
            due,
            pages,
            server,
            root,
            id,
            down,
            _tmp: tmp,
        };
        app.pump();
        app.s.sync_folder_now(&app.id.clone());
        app.pump();
        app
    }

    fn pump(&mut self) {
        let done = self.done.recv_timeout(WAIT).unwrap();
        self.s.apply_folder_done(done, None);
    }

    /// Runs what the poller's callback runs.
    fn poll(&mut self) {
        self.s.poll_folder(&self.id.clone());
    }

    fn requests(&self) -> usize {
        self.server.seen.lock().unwrap().len()
    }
}

#[test]
fn a_poll_pulls_a_live_doc_and_a_local_edit_is_pushed_without_sync_now() {
    let mut app = App::new();
    app.pages
        .lock()
        .unwrap()
        .insert("d1".into(), doc("Plan", "from the web"));
    app.poll();
    app.pump();
    assert_eq!(
        fs::read_to_string(app.root.join("Plan.md")).unwrap(),
        "from the web"
    );

    write(&app.root, "a.md", "# A2");
    app.s.folder_changed_on_disk(&app.id.clone());
    let id = app
        .due
        .recv_timeout(WAIT)
        .expect("the edit nudges the poll");
    app.s.poll_folder(&id);
    app.pump();
    app.pump();
    assert_eq!(app.s.pending_folder_changes(), 0);
    assert!(
        app.server
            .seen
            .lock()
            .unwrap()
            .iter()
            .any(|r| { r.method == "POST" && r.path == "/api/v1/artifacts/mine1/versions" })
    );
}

/// Long enough for a nudge to reach the channel, to show that none does.
const QUIET: Duration = Duration::from_millis(500);

#[test]
fn a_timer_tick_during_a_sync_does_not_queue_another() {
    let mut app = App::new();
    app.poll();
    app.poll();
    app.pump();
    assert!(app.due.recv_timeout(QUIET).is_err());
    assert!(app.done.try_recv().is_err(), "one sync at a time");
}

#[test]
fn an_edit_during_a_sync_runs_once_more_only_if_the_instance_answered() {
    for down in [false, true] {
        let mut app = App::new();
        app.down.store(down, Ordering::Release);
        app.poll();
        app.s.folder_changed_on_disk(&app.id.clone());
        assert_eq!(app.due.recv_timeout(WAIT).unwrap(), app.id, "the edit");
        app.pump();
        app.pump();
        assert_eq!(app.due.recv_timeout(QUIET).is_ok(), !down, "down: {down}");
    }
}

#[test]
fn a_failing_background_poll_raises_no_banner() {
    let mut app = App::new();
    app.pages.lock().unwrap().insert(
        "b1".into(),
        bundle("x", &[("index.html", "i"), ("..", "e")]),
    );
    app.poll();
    app.pump();
    assert_eq!(app.s.folder_error, None);
    assert!(app.s.folders.last().unwrap().error.is_some());
}

#[test]
fn paused_removed_and_signed_out_folders_are_not_polled() {
    let mut app = App::new();
    let before = app.requests();
    app.s.set_folder_paused(&app.id.clone(), true);
    app.pump();
    app.poll();
    app.s.set_folder_paused(&app.id.clone(), false);
    app.pump();
    let instance = app.s.folders.last().unwrap().instance_id.clone();
    app.s.sign_out_scanned(&instance);
    while app.s.folder_sync.scans_outstanding() {
        app.pump();
    }
    app.poll();
    app.s.remove_folder(&app.id.clone());
    app.poll();
    assert_eq!(app.requests(), before);
}

#[test]
fn a_renamed_doc_is_neither_published_nor_archived() {
    let mut s = Synced::new();
    s.put("d1", doc("Plan", "v1"));
    s.sync().unwrap();
    fs::rename(s.root.join("Plan.md"), s.root.join("Renamed.md")).unwrap();
    assert!(s.sync().unwrap_err().contains("live Doc"));
    assert!(s.writes().is_empty(), "{:?}", s.writes());
}

#[test]
fn a_bundle_with_nothing_to_write_is_fetched_once() {
    let mut s = Synced::new();
    s.put("b1", bundle("app", &[("app.js", "j"), ("app.css", "c")]));
    assert!(s.sync().is_err());
    s.server.seen.lock().unwrap().clear();
    assert!(s.sync().is_err());
    assert_eq!(s.requests().len(), 1, "{:?}", s.requests());
}

#[test]
fn no_other_page_is_written_inside_a_bundle_directory() {
    let single = |format: &'static str| Page {
        format,
        entry: "doc.md".into(),
        files: files(&[("doc.md", "other")]),
        ..bundle("site/notes.md", &[])
    };
    let site = || bundle("site", &[("index.html", "i"), ("b.txt", "b")]);
    for format in ["doc", "markdown"] {
        let mut s = Synced::new();
        s.put("a1", site());
        s.put("z1", single(format));
        s.sync().unwrap();
        assert_eq!(s.names("site"), ["b.txt", "index.html"], "{format}");
        // Nor on a later sync, when the bundle is already bound.
        s.sync().unwrap();
        assert_eq!(s.names("site"), ["b.txt", "index.html"], "{format}");

        let mut s = Synced::new();
        s.put("a1", single(format));
        s.put("z1", site());
        s.sync().unwrap();
        assert_eq!(s.names("site"), ["notes.md"], "{format}");
    }
}

#[test]
fn a_page_that_became_a_bundle_is_left_alone_and_fetched_once() {
    let mut s = Synced::new();
    {
        let mut pages = s.pages.lock().unwrap();
        let p = pages.get_mut("mine1").unwrap();
        p.version += 1;
        p.files.insert("more.txt".into(), "m".into());
    }
    s.sync().unwrap();
    s.server.seen.lock().unwrap().clear();
    s.sync().unwrap();
    assert_eq!(s.requests().len(), 1, "{:?}", s.requests());
    assert_eq!(s.read("a.md").as_deref(), Some("# A"));
}

#[test]
fn sync_now_taking_over_a_poll_clears_the_old_result() {
    let mut s = Synced::new();
    s.put("b1", bundle("app", &[("app.js", "j"), ("app.css", "c")]));
    assert!(s.sync().is_err());
    let _job = s.engine.begin_background_sync(&s.id, token()).unwrap();
    assert!(matches!(s.status().state, SyncState::Error(_)));
    assert!(s.engine.promote(&s.id));
    assert_eq!(s.status().state, SyncState::Syncing);
}

#[test]
fn a_registry_with_an_unsafe_bundle_directory_is_refused() {
    let tmp = TempDir::new();
    for (bundle, ok) in [("site", true), ("../x", false), ("other", false)] {
        let record = json!({"version": 1, "folders": [{
            "folderId": "f", "instanceOrigin": "https://x.example", "displayName": "n",
            "rootPath": tmp.0, "paused": false, "lastSyncedAt": null, "baseline": {},
            "remoteFiles": {"site/index.html":
                {"artifactId": "a", "version": 1, "bundle": bundle}},
        }]});
        let data = tmp.sub("data");
        write(&data, "synced-folders.json", &record.to_string());
        let engine = FolderSyncEngine::open(&data);
        assert_eq!(engine.load_error().is_none(), ok, "{bundle}");
    }
}
