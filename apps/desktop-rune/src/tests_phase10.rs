//! Phase 10: update download, verification and install handoff; notifications; tray, menu and
//! Find wiring.

use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use rune::{Env, Key, Runtime, Tx};
use rune_update::model::TargetOs;
use rune_update::transport::{HttpRequest, HttpResponse, Transport, TransportError};
use sha2::{Digest, Sha512};

use crate::app_menu::{MenuAction, app_menu_model};
use crate::desktop::{TrayAction, TrayMenuEntry, TrayMenuModel, apply_tray_action};
use crate::notifications::{
    MemoryNotifications, NotificationCenter, artifact_url, parse_feed, sanitize,
};
use crate::state::{AppState, DesktopScreen, UpdateBannerState, UpdateCheck};
use crate::tests_phase6::TempDir;
use crate::update_install::{
    AssetTransport, Handoff, ReleaseTransport, StagedArtifact, UpdateInstaller, UpdateService,
    download_update, handoff_for, is_allowed_redirect, is_r2_manifest_url, replace_and_launch,
    usable_appimage, verify_staged,
};
use crate::updater::{
    DESKTOP_UPDATE_FEED_URL, DesktopUpdateController, UpdaterError, current_target_platform,
    sha256_hex,
};
use crate::webview_platform::WebViewHostCoordinator;
use crate::webview_platform::headless::HeadlessWebViewBackend;

const PAYLOAD: &[u8] = b"an installer payload, long enough to hash";

fn asset_url(version: &str, name: &str) -> String {
    format!(
        "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v{version}-desktop/Open-Artifacts-{version}-{name}"
    )
}

/// Serves a `latest*.yml` for every platform and one payload.
struct FakeRelease {
    version: String,
    payload: Vec<u8>,
    digest_of: Vec<u8>,
    size: usize,
    host: Option<String>,
    requests: Mutex<Vec<String>>,
}

impl FakeRelease {
    fn new(payload: &[u8]) -> Self {
        Self {
            version: "9.9.9".into(),
            payload: payload.to_vec(),
            digest_of: payload.to_vec(),
            size: payload.len(),
            host: None,
            requests: Mutex::new(Vec::new()),
        }
    }

    fn manifest(&self) -> String {
        let sha = rune_base64::STANDARD.encode(Sha512::digest(&self.digest_of));
        let files: String = [
            "mac-arm64.zip",
            "mac-x64.zip",
            "win-x64-setup.exe",
            "linux-x86_64.AppImage",
            "linux-arm64.AppImage",
        ]
        .iter()
        .map(|n| {
            let url = match &self.host {
                Some(host) => format!("{host}/{n}"),
                None => asset_url(&self.version, n),
            };
            format!(
                "  - url: {url}\n    sha512: {sha}\n    size: {}\n",
                self.size
            )
        })
        .collect();
        format!("version: {}\nfiles:\n{files}", self.version)
    }
}

impl Transport for FakeRelease {
    fn get(&self, req: &HttpRequest) -> Result<HttpResponse, TransportError> {
        self.requests.lock().unwrap().push(req.url.clone());
        let body = if req.url.ends_with(".yml") {
            self.manifest().into_bytes()
        } else {
            self.payload.clone()
        };
        Ok(HttpResponse {
            status: 200,
            headers: Vec::new(),
            body: Box::new(std::io::Cursor::new(body)),
        })
    }
}

fn controller() -> DesktopUpdateController {
    DesktopUpdateController::new(
        "1.0.0",
        DESKTOP_UPDATE_FEED_URL,
        current_target_platform(),
        false,
    )
}

fn fetch(
    release: &FakeRelease,
    dir: &Path,
    cancel: &AtomicBool,
) -> Result<StagedArtifact, UpdaterError> {
    let offer = controller().offer(release)?.expect("an offer");
    download_update(release, &offer, dir, cancel, |_| {}, || {})
}

fn files(dir: &Path) -> Vec<PathBuf> {
    match fs::read_dir(dir) {
        Ok(entries) => entries.map(|e| e.unwrap().path()).collect(),
        Err(_) => Vec::new(),
    }
}

#[test]
fn download_stages_a_private_verified_file() {
    let tmp = TempDir::new();
    let dir = tmp.0.join("updates");
    let release = FakeRelease::new(PAYLOAD);
    let offer = controller().offer(&release).unwrap().unwrap();
    let mut percents = Vec::new();
    let mut verifying = false;
    let staged = download_update(
        &release,
        &offer,
        &dir,
        &AtomicBool::new(false),
        |p| percents.push(p),
        || verifying = true,
    )
    .unwrap();
    assert_eq!(staged.version, "9.9.9");
    assert_eq!(staged.sha256, sha256_hex(PAYLOAD));
    assert_eq!(fs::read(&staged.path).unwrap(), PAYLOAD);
    assert_eq!(files(&dir), vec![staged.path.clone()]);
    assert_eq!(percents.last(), Some(&100));
    assert!(verifying);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&staged.path), 0o600);
        assert_eq!(mode(&dir), 0o700);
    }
    assert_eq!(verify_staged(&staged), Ok(()));
}

#[test]
fn bad_digest_short_and_long_payloads_leave_nothing_behind() {
    let tmp = TempDir::new();
    let dir = tmp.0.join("updates");
    let cancel = AtomicBool::new(false);

    let mut tampered = FakeRelease::new(PAYLOAD);
    tampered.payload[0] ^= 1;
    let mut short = FakeRelease::new(PAYLOAD);
    short.payload.pop();
    let mut long = FakeRelease::new(PAYLOAD);
    long.payload.push(0);
    for release in [tampered, short, long] {
        assert!(fetch(&release, &dir, &cancel).is_err());
        assert!(files(&dir).is_empty());
    }
}

#[test]
fn untrusted_host_and_oversized_offers_are_refused_before_download() {
    let mut evil = FakeRelease::new(PAYLOAD);
    evil.host = Some("https://evil.example".into());
    assert!(matches!(
        controller().offer(&evil),
        Err(UpdaterError::DisallowedAssetUrl(_))
    ));
    assert_eq!(evil.requests.lock().unwrap().len(), 1, "manifest only");

    let release = FakeRelease::new(PAYLOAD);
    assert!(matches!(
        controller().with_max_payload_bytes(5).offer(&release),
        Err(UpdaterError::PayloadTooLarge { .. })
    ));
}

#[test]
fn cancel_stops_the_download_and_removes_the_partial_file() {
    let tmp = TempDir::new();
    let dir = tmp.0.join("updates");
    let release = FakeRelease::new(PAYLOAD);
    let result = fetch(&release, &dir, &AtomicBool::new(true));
    assert_eq!(result.unwrap_err(), UpdaterError::Cancelled);
    assert!(files(&dir).is_empty());
}

#[cfg(unix)]
#[test]
fn linked_cache_directory_and_swapped_artifacts_are_refused() {
    use std::os::unix::fs::symlink;
    let tmp = TempDir::new();
    let real = tmp.0.join("real");
    fs::create_dir(&real).unwrap();
    let linked = tmp.0.join("updates");
    symlink(&real, &linked).unwrap();
    let cancel = AtomicBool::new(false);
    assert!(fetch(&FakeRelease::new(PAYLOAD), &linked, &cancel).is_err());
    assert!(files(&real).is_empty());

    let dir = tmp.0.join("cache");
    let staged = fetch(&FakeRelease::new(PAYLOAD), &dir, &cancel).unwrap();
    fs::write(&staged.path, b"swapped").unwrap();
    assert!(verify_staged(&staged).is_err());
    let elsewhere = tmp.0.join("elsewhere");
    fs::write(&elsewhere, PAYLOAD).unwrap();
    fs::remove_file(&staged.path).unwrap();
    symlink(&elsewhere, &staged.path).unwrap();
    assert!(verify_staged(&staged).is_err());
}

#[test]
fn redirects_stay_on_the_release_hosts() {
    for ok in [
        "https://objects.githubusercontent.com/x?sig=1&tok=a%2Fb",
        "https://release-assets.githubusercontent.com/x",
        &asset_url("9.9.9", "mac-x64.zip"),
        "https://downloads.open-artifacts.com/desktop/v9.9.9-desktop/Open-Artifacts-9.9.9-mac-arm64.zip",
        "https://downloads.open-artifacts.com/desktop/v9.9.9-desktop.2/Open-Artifacts-9.9.9-win-x64-setup.exe",
    ] {
        assert!(is_allowed_redirect(ok, false), "{ok}");
    }
    for bad in [
        "http://objects.githubusercontent.com/x",
        "https://evil.example/x",
        "https://objects.githubusercontent.com.evil.example/x",
        "https://user@objects.githubusercontent.com/x",
        "https://objects.githubusercontent.com:8443/x",
        "https://objects.githubusercontent.com/x#frag",
        "https://objects.githubusercontent.com/a/../b?sig=1",
        "https://github.com/someone/else/releases/download/v1/x",
        "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v9.9.9-desktop/Open-Artifacts-9.9.9-mac-x64.zip?x=1",
        "https://downloads.open-artifacts.com/desktop/latest.yml",
        "https://downloads.open-artifacts.com/desktop/v2/../latest.yml",
        "https://downloads.open-artifacts.com/desktop/v9.9.9-desktop/a%2fb#x",
        "https://downloads.open-artifacts.com/desktop/v9.9.9-desktop/Open-Artifacts-9.9.9-mac-arm64.zip?x=1",
        "https://downloads.open-artifacts.com/desktop/v9.9.9-desktop/Open-Artifacts-9.9.9-mac-arm64.dmg",
        "http://127.0.0.1:1/x",
    ] {
        assert!(!is_allowed_redirect(bad, false), "{bad}");
    }
    assert!(is_allowed_redirect("http://127.0.0.1:1/x", true));
}

#[test]
fn production_feed_uses_r2_and_release_transport_distinguishes_manifests_from_assets() {
    assert_eq!(
        DESKTOP_UPDATE_FEED_URL,
        "https://downloads.open-artifacts.com/desktop"
    );
    assert_eq!(
        UpdateService::production().feed_url,
        "https://downloads.open-artifacts.com/desktop"
    );
    for manifest_url in [
        "https://downloads.open-artifacts.com/desktop/latest-mac.yml",
        "https://downloads.open-artifacts.com/desktop/latest.yml",
        "https://downloads.open-artifacts.com/desktop/latest-linux.yml",
    ] {
        assert!(is_r2_manifest_url(manifest_url), "{manifest_url}");
        // Asset redirects must still refuse manifest URLs.
        assert!(!is_allowed_redirect(manifest_url, false), "{manifest_url}");
    }
    for non_manifest in [
        "https://downloads.open-artifacts.com/desktop/v9.9.9-desktop/Open-Artifacts-9.9.9-mac-arm64.zip",
        "https://downloads.open-artifacts.com/desktop/latest.yml?x=1",
        "https://downloads.open-artifacts.com/desktop/latest.yml#frag",
        "https://downloads.open-artifacts.com/desktop/v2/../latest.yml",
        "https://downloads.open-artifacts.com/desktop/desktop-release.json",
        "https://open-artifacts.com/desktop/latest.yml",
    ] {
        assert!(!is_r2_manifest_url(non_manifest), "{non_manifest}");
    }

    // ReleaseTransport fails closed on uppercase hosts, explicit :443, arbitrary HTTPS URLs,
    // and traversal/query paths without leaking secrets or falling through to UreqTransport.
    let transport = ReleaseTransport::default();
    for bad_url in [
        "https://DOWNLOADS.OPEN-ARTIFACTS.COM/desktop/latest.yml",
        "https://downloads.open-artifacts.com:443/desktop/latest.yml",
        "https://user:secretpass@evil.example/latest.yml?token=supersecrettoken#frag",
        "https://open-artifacts.com/desktop/latest.yml",
        "https://downloads.open-artifacts.com/desktop/v2/../latest.yml",
        "https://downloads.open-artifacts.com/desktop/latest.yml?x=1",
    ] {
        let Err(err) = transport.get(&HttpRequest {
            url: bad_url.into(),
            headers: Vec::new(),
            timeout: None,
        }) else {
            panic!("ReleaseTransport should refuse {bad_url}");
        };
        assert!(
            matches!(err, TransportError::RedirectRefused(_)),
            "{bad_url}: {err:?}"
        );
        let msg = err.to_string();
        assert!(!msg.contains("secretpass"), "userinfo leaked: {msg}");
        assert!(!msg.contains("supersecrettoken"), "query leaked: {msg}");
        assert!(!msg.contains("#frag"), "fragment leaked: {msg}");
    }
}

/// Answers each connection with the next response.
fn serve(responses: Vec<String>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let own = base.clone();
    thread::spawn(move || {
        for response in responses {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let _ = stream.read(&mut request);
            let _ = stream.write_all(response.replace("{base}", &own).as_bytes());
        }
    });
    base
}

fn get(url: String) -> Result<HttpResponse, TransportError> {
    AssetTransport::new(true).get(&HttpRequest {
        url,
        headers: Vec::new(),
        timeout: None,
    })
}

#[test]
fn asset_transport_follows_allowed_redirects_and_refuses_others() {
    let found = |to: &str| {
        format!(
            "HTTP/1.1 302 Found\r\nLocation: {to}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
    };
    let ok = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi".to_owned();
    let base = serve(vec![found("{base}/b"), ok]);
    let mut body = String::new();
    get(format!("{base}/a"))
        .unwrap()
        .body
        .read_to_string(&mut body)
        .unwrap();
    assert_eq!(body, "hi");

    let base = serve(vec![found(
        "https://user:secretpass@evil.example/x?X-Amz-Signature=supersecrettoken#frag",
    )]);
    let Err(err) = get(format!("{base}/a")) else {
        panic!("expected RedirectRefused");
    };
    assert!(matches!(err, TransportError::RedirectRefused(_)));
    let msg = err.to_string();
    assert!(!msg.contains("supersecrettoken"), "query leaked: {msg}");
    assert!(!msg.contains("secretpass"), "userinfo leaked: {msg}");
    assert!(!msg.contains("#frag"), "fragment leaked: {msg}");

    let base = serve(vec![found(
        "https://downloads.open-artifacts.com/desktop/v2/../latest.yml",
    )]);
    assert!(matches!(
        get(format!("{base}/a")),
        Err(TransportError::RedirectRefused(_))
    ));
}

#[test]
fn install_handoff_never_goes_through_a_shell() {
    let path = Path::new("/tmp/a b;$(x).zip");
    assert_eq!(
        handoff_for(TargetOs::Macos, path, None),
        Handoff::Spawn {
            program: "/usr/bin/open".into(),
            args: vec![path.into()],
        }
    );
    assert_eq!(
        handoff_for(TargetOs::Windows, path, None),
        Handoff::Spawn {
            program: path.into(),
            args: Vec::new(),
        }
    );
    let running = Path::new("/opt/Open Artifacts.AppImage");
    assert_eq!(
        handoff_for(TargetOs::Linux, path, Some(running)),
        Handoff::Replace {
            target: running.into(),
            source: path.into(),
        }
    );
    assert_eq!(
        handoff_for(TargetOs::Linux, path, None),
        Handoff::Spawn {
            program: "xdg-open".into(),
            args: vec!["/tmp".into()],
        }
    );
}

#[test]
fn a_failed_relaunch_puts_the_old_app_back() {
    let tmp = TempDir::new();
    let target = tmp.0.join("app");
    let source = tmp.0.join("new");
    fs::write(&target, b"old").unwrap();
    fs::write(&source, b"new").unwrap();
    let failed = replace_and_launch(&target, &source, |_| Err(std::io::Error::other("no")));
    assert!(failed.is_err());
    assert_eq!(fs::read(&target).unwrap(), b"old");

    let mut launched = None;
    replace_and_launch(&target, &source, |p| {
        launched = Some(fs::read(p)?);
        Ok(())
    })
    .unwrap();
    assert_eq!(launched.as_deref(), Some(b"new".as_slice()));
    assert_eq!(fs::read(&target).unwrap(), b"new");
    assert_eq!(files(&tmp.0).len(), 2, "no backup or partial copy left");
}

#[derive(Default)]
struct FakeInstaller {
    installed: Mutex<Vec<String>>,
    fail: AtomicBool,
}

impl UpdateInstaller for FakeInstaller {
    fn install(&self, artifact: &StagedArtifact) -> Result<(), String> {
        if self.fail.load(Ordering::Relaxed) {
            return Err("refused".into());
        }
        self.installed
            .lock()
            .unwrap()
            .push(artifact.version.clone());
        Ok(())
    }
}

/// Swaps in the recording webview, holding `text` as its page.
fn headless_webview(s: &mut AppState, text: &str) {
    let mut backend = HeadlessWebViewBackend::new();
    backend.set_mock_document_text(text);
    s.webview_host = WebViewHostCoordinator::new(Box::new(backend));
    s.sync_active_webview(None);
}

fn scene(name: &str) -> AppState {
    let mut s = AppState::default_demo();
    s.apply_scene(name);
    s
}

fn runtime(s: AppState, size: (f32, f32)) -> Runtime<AppState> {
    let mut rt = Runtime::new(s, crate::ui::view, size, Env::new(false, 2.0));
    rt.frame(0.0);
    rt.frame(1.0);
    rt
}

fn texts(rt: &Runtime<AppState>) -> String {
    rt.elements()
        .into_iter()
        .filter_map(|e| e.text)
        .collect::<Vec<_>>()
        .join("\n")
}

fn clean(s: &mut AppState) {
    for tm in s.tab_managers.values_mut() {
        tm.clear_all_dirty();
    }
    s.folders.clear();
}

fn update_app(release: FakeRelease, dir: &Path) -> (AppState, Arc<FakeInstaller>) {
    let installer = Arc::new(FakeInstaller::default());
    let mut s = scene("tabs-updates-light");
    clean(&mut s);
    s.updates.service = UpdateService {
        current_version: "1.0.0".into(),
        feed_url: DESKTOP_UPDATE_FEED_URL.into(),
        allow_loopback_http: false,
        transport: Arc::new(release),
        dir: Some(dir.to_path_buf()),
        installer: installer.clone(),
    };
    s.update_check = UpdateCheck::Available {
        version: "9.9.9".into(),
    };
    (s, installer)
}

#[test]
fn download_then_restart_to_install_from_the_updates_tab() {
    let tmp = TempDir::new();
    let (s, installer) = update_app(FakeRelease::new(PAYLOAD), &tmp.0);
    let mut rt = runtime(s, (1280.0, 800.0));
    rt.click("settings-download-update");
    assert_eq!(
        rt.state.update_check,
        UpdateCheck::Ready {
            version: "9.9.9".into()
        }
    );
    assert_eq!(
        rt.state.update_state,
        UpdateBannerState::Ready {
            version: "9.9.9".into()
        }
    );
    rt.frame(2.0);
    rt.click("settings-install-update");
    assert_eq!(*installer.installed.lock().unwrap(), vec!["9.9.9"]);
    assert!(rt.state.quit_cleared);
}

#[test]
fn unsaved_work_blocks_the_install_and_a_refused_handoff_can_retry() {
    let tmp = TempDir::new();
    let (mut s, installer) = update_app(FakeRelease::new(PAYLOAD), &tmp.0);
    s.download_update();
    let id = s.registry.active_instance_id.clone().unwrap();
    let tm = s.tab_managers.get_mut(&id).unwrap();
    let tab = tm
        .open_tab(&format!("{}/a/abc", tm.instance_origin), None)
        .unwrap();
    tm.mark_tab_dirty(&tab.id, true);
    let mut rt = runtime(s, (1280.0, 800.0));
    rt.update(|s: &mut AppState, tx: &mut Tx| s.restart_to_install(tx));
    assert!(rt.state.quit_prompt.is_some());
    assert!(installer.installed.lock().unwrap().is_empty());

    installer.fail.store(true, Ordering::Relaxed);
    rt.update(|s: &mut AppState, tx: &mut Tx| {
        s.quit_prompt = None;
        for tm in s.tab_managers.values_mut() {
            tm.clear_all_dirty();
        }
        s.restart_to_install(tx);
    });
    assert!(!rt.state.quit_cleared);
    assert_eq!(
        rt.state.update_check,
        UpdateCheck::InstallFailed {
            version: "9.9.9".into()
        }
    );
}

#[test]
fn a_failed_download_offers_retry() {
    let tmp = TempDir::new();
    let mut release = FakeRelease::new(PAYLOAD);
    release.payload[0] ^= 1;
    let (mut s, _) = update_app(release, &tmp.0);
    s.download_update();
    assert_eq!(
        s.update_check,
        UpdateCheck::DownloadFailed {
            version: "9.9.9".into()
        }
    );
    let rt = runtime(s, (1280.0, 800.0));
    let shown = texts(&rt);
    assert!(shown.contains("Retry"), "{shown}");
}

fn states() -> [(UpdateCheck, &'static str, &'static str); 6] {
    let v = || "9.9.9".to_owned();
    [
        (
            UpdateCheck::Available { version: v() },
            "Version 9.9.9 is available.",
            "Download update",
        ),
        (
            UpdateCheck::Downloading {
                version: v(),
                percent: 40,
            },
            "Downloading version 9.9.9 · 40%",
            "Cancel",
        ),
        (
            UpdateCheck::Verifying { version: v() },
            "Verifying version 9.9.9…",
            "Cancel",
        ),
        (
            UpdateCheck::Ready { version: v() },
            "Version 9.9.9 is ready to install.",
            "Restart to update",
        ),
        (
            UpdateCheck::DownloadFailed { version: v() },
            "Download failed. Try again.",
            "Retry",
        ),
        (
            UpdateCheck::InstallFailed { version: v() },
            "Could not start the installer. Try again.",
            "Retry",
        ),
    ]
}

#[test]
fn update_states_fit_both_widths_and_themes() {
    for size in [(1280.0, 800.0), (390.0, 844.0)] {
        for theme in ["light", "dark"] {
            for (state, detail, action) in states() {
                let mut s = scene(&format!("tabs-updates-{theme}"));
                s.update_check = state;
                let rt = runtime(s, size);
                let shown = texts(&rt);
                assert!(shown.contains(detail), "{detail}: {shown}");
                assert!(shown.contains(action), "{action}: {shown}");
                let warnings: Vec<String> = rt
                    .overflow_warnings()
                    .into_iter()
                    .map(|w| w.message)
                    .collect();
                assert!(warnings.is_empty(), "{size:?} {detail}: {warnings:#?}");
            }
        }
    }
}

#[test]
fn titlebar_pill_opens_the_update_card_and_later_closes_it() {
    let mut rt = runtime(scene("update-ready"), (1280.0, 800.0));
    rt.click("update-ready-pill");
    rt.frame(2.0);
    assert!(rt.state.update_open);
    assert_eq!(rt.state.screen, DesktopScreen::Workspace);
    assert!(!rt.state.webview_visible_for_window(None));
    let shown = texts(&rt);
    assert!(shown.contains("Restart to update"), "{shown}");
    assert!(
        !shown.contains("restore"),
        "tabs do not restore yet: {shown}"
    );
    rt.click("update-later");
    assert!(!rt.state.update_open);
    rt.frame(3.0);
    rt.click("update-ready-pill");
    rt.update(|s: &mut AppState, tx: &mut Tx| {
        let escape = rune::KeyEvent {
            key: Key::Escape,
            mods: rune::Mods::default(),
        };
        assert!(crate::desktop::on_key(s, &escape, tx));
    });
    assert!(!rt.state.update_open);
}

#[test]
fn compact_pills_are_short_and_keep_the_full_accessible_name() {
    for (name, key, short, full) in [
        (
            "update-card-ready-light",
            "update-ready-pill",
            "Update ready",
            "Update ready · v0.680.0",
        ),
        (
            "update-card-downloading-dark",
            "update-downloading-pill",
            "Updating 40%",
            "Downloading 0.680.0 · 40%",
        ),
    ] {
        for (size, shown) in [((390.0, 844.0), short), ((1280.0, 800.0), full)] {
            let rt = runtime(scene(name), size);
            let pill = rt
                .elements()
                .into_iter()
                .find(|e| e.key.as_deref().is_some_and(|k| k.ends_with(key)))
                .expect(key);
            assert_eq!(pill.label.as_deref(), Some(full), "{size:?}");
            assert!(texts(&rt).lines().any(|l| l == shown), "{shown}");
            // The trailing drag spacer may be squeezed; no control may be.
            let clipped: Vec<String> = rt
                .overflow_warnings()
                .into_iter()
                .map(|w| w.message)
                .filter(|m| !m.contains("oa-tab-strip/#"))
                .collect();
            assert!(clipped.is_empty(), "{size:?} {name} {clipped:#?}");
        }
    }
}

#[test]
fn a_cancelled_attempt_leaves_another_attempts_partial_file() {
    let tmp = TempDir::new();
    let dir = tmp.0.join("updates");
    fs::create_dir(&dir).unwrap();
    let other = dir.join("Open-Artifacts-9.9.9.zip.0011.part");
    fs::write(&other, b"in progress").unwrap();
    let cancel = AtomicBool::new(true);
    assert!(fetch(&FakeRelease::new(PAYLOAD), &dir, &cancel).is_err());
    assert!(other.exists());
    let staged = fetch(&FakeRelease::new(PAYLOAD), &dir, &AtomicBool::new(false)).unwrap();
    assert!(
        other.exists(),
        "a fresh partial file may still be written to"
    );
    assert!(staged.path.exists());
}

#[test]
fn dot_segments_cannot_leave_the_release_path() {
    let gh_prefix = crate::updater::DESKTOP_RELEASES_DOWNLOAD_PREFIX;
    let r2_prefix = crate::updater::DESKTOP_R2_DOWNLOADS_PREFIX;
    assert!(is_allowed_redirect(
        &format!("{r2_prefix}v0.660.0-desktop/Open-Artifacts-0.660.0-mac-arm64.zip"),
        false
    ));
    for prefix in [gh_prefix, r2_prefix] {
        for bad in [
            format!("{prefix}v1/../../../../evil/repo/releases/download/x"),
            format!("{prefix}%2e%2e/%2E%2E/x"),
        ] {
            assert!(!is_allowed_redirect(&bad, false), "{bad}");
        }
    }
}

#[cfg(unix)]
#[test]
fn appimage_must_be_an_absolute_regular_file() {
    let tmp = TempDir::new();
    let app = tmp.0.join("app");
    fs::write(&app, b"app").unwrap();
    let link = tmp.0.join("link");
    std::os::unix::fs::symlink(&app, &link).unwrap();
    assert_eq!(usable_appimage(app.clone().into()), Some(app));
    for bad in [PathBuf::new(), PathBuf::from("app"), link, tmp.0.clone()] {
        assert_eq!(usable_appimage(bad.clone().into()), None, "{bad:?}");
    }
}

#[test]
fn a_windows_notification_link_opens_the_artifact() {
    let (mut s, other, origin) = two_instances();
    let target: String =
        url::form_urlencoded::byte_serialize(format!("{origin}/a/abc").as_bytes()).collect();
    let link = format!("open-artifacts://notification/1?instance={other}&url={target}");
    assert!(crate::single_instance::validate_forwardable_deep_link(&link, false).is_ok());
    s.screen = DesktopScreen::Settings;
    assert!(s.handle_deep_link(&link));
    assert_eq!(s.screen, DesktopScreen::Workspace);
    assert_eq!(
        s.tab_managers[&other].active_tab().url,
        format!("{origin}/a/abc")
    );
    let evil = format!(
        "open-artifacts://notification/1?instance={other}&url=https%3A%2F%2Fevil.example%2Fa%2Fabc"
    );
    assert!(!s.handle_deep_link(&evil));
}

#[test]
fn signing_out_drops_that_workspaces_tray_counts() {
    let (mut s, other, _) = two_instances();
    s.apply_desktop_feed(&other, 200, &feed("", ""), 0, true);
    assert_eq!(s.pending_decisions, 1);
    assert!(s.confirm_sign_out_instance(&other));
    assert_eq!(s.pending_decisions, 0);
}

#[test]
fn update_anyway_past_unsaved_work_still_launches_the_installer() {
    let tmp = TempDir::new();
    let (mut s, installer) = update_app(FakeRelease::new(PAYLOAD), &tmp.0);
    s.download_update();
    let id = s.registry.active_instance_id.clone().unwrap();
    let tm = s.tab_managers.get_mut(&id).unwrap();
    let tab = tm
        .open_tab(&format!("{}/a/abc", tm.instance_origin), None)
        .unwrap();
    tm.mark_tab_dirty(&tab.id, true);
    let mut rt = runtime(s, (1280.0, 800.0));
    rt.update(|s: &mut AppState, tx: &mut Tx| s.restart_to_install(tx));
    rt.frame(2.0);
    rt.click("quit-guard-discard");
    assert_eq!(*installer.installed.lock().unwrap(), vec!["9.9.9"]);
}

#[test]
fn find_bar_shows_a_count_only_when_the_webview_reports_one() {
    for (name, count) in [("find-count-light", true), ("find-nocount-dark", false)] {
        for size in [(1280.0, 800.0), (390.0, 844.0)] {
            let rt = runtime(scene(name), size);
            assert_eq!(texts(&rt).contains("2 / 7"), count, "{name}");
            // Only the bar's own layout; the title bar is covered elsewhere.
            let clipped: Vec<String> = rt
                .overflow_warnings()
                .into_iter()
                .map(|w| w.message)
                .filter(|m| m.contains("oa-find-bar"))
                .collect();
            assert!(clipped.is_empty(), "{size:?} {name} {clipped:#?}");
        }
    }
}

const ORIGIN: &str = "https://hq.open-artifacts.app";

fn feed(items: &str, extra: &str) -> Vec<u8> {
    format!(r#"{{"items":[{items}],"cursor":"c1","counts":{{"asks":1}}{extra}}}"#).into_bytes()
}

fn item(id: &str, kind: &str, href: &str, text: &str) -> String {
    format!(
        r#"{{"id":"{id}","kind":"{kind}","artifact":{{"id":"abc","title":"Plan"}},"actor":{{"name":"Sam"}},"text":{},"href":"{href}","createdAt":"2026-01-01T00:00:00Z"}}"#,
        serde_json::to_string(text).unwrap()
    )
}

#[test]
fn notification_links_must_name_the_artifact_on_that_workspace() {
    assert_eq!(
        artifact_url(ORIGIN, "abc", "/a/abc?thread=t1").as_deref(),
        Some("https://hq.open-artifacts.app/a/abc?thread=t1")
    );
    assert!(artifact_url(ORIGIN, "abc", "/a/abc/v/2").is_some());
    for href in [
        "https://evil.example/a/abc",
        "//evil.example/a/abc",
        "https://u@hq.open-artifacts.app/a/abc",
        "/a/other",
        "/settings",
        "/a/abc/v/0",
        "javascript:alert(1)",
    ] {
        assert_eq!(artifact_url(ORIGIN, "abc", href), None, "{href}");
    }
    assert_eq!(artifact_url(ORIGIN, "../x", "/a/../x"), None);
}

#[test]
fn untrusted_text_is_stripped_and_bounded() {
    assert_eq!(sanitize("a\u{0}b\r\n\tc\u{202e}d", 64), "ab cd");
    assert_eq!(sanitize(&"x".repeat(500), 8).chars().count(), 8);
}

#[test]
fn the_feed_alerts_once_after_the_first_poll_and_coalesces_bursts() {
    let mut center = NotificationCenter::default();
    let apply = |c: &mut NotificationCenter, body: Vec<u8>, at: u64, watching: bool| {
        c.apply("i1", ORIGIN, parse_feed(&body).unwrap(), at, watching)
    };
    let first = feed(&item("1", "ask", "/a/abc", "Ship?"), "");
    assert!(
        apply(&mut center, first.clone(), 0, false).is_none(),
        "history is silent"
    );
    assert!(apply(&mut center, first, 1_000, false).is_none(), "seen");

    let one = apply(
        &mut center,
        feed(&item("2", "ask", "/a/abc?thread=t", "Now?"), ""),
        20_000,
        false,
    )
    .unwrap();
    assert_eq!(one.title, "Sam needs your decision");
    assert_eq!(one.body, "Plan: Now?");
    assert_eq!(one.url, format!("{ORIGIN}/a/abc?thread=t"));
    assert_eq!(one.instance_id, "i1");

    // Within the rate limit nothing posts; the next one reports both.
    let held = feed(&item("3", "reply", "/a/abc", "ok"), "");
    assert!(apply(&mut center, held, 21_000, false).is_none());
    let burst = apply(
        &mut center,
        feed(&item("4", "mention", "/a/abc", "@you"), ""),
        40_000,
        false,
    )
    .unwrap();
    assert_eq!(burst.title, "2 new notifications");

    let seen = feed(&item("5", "reply", "/a/abc", "x"), "");
    assert!(
        apply(&mut center, seen, 60_000, true).is_none(),
        "already looking"
    );
}

#[test]
fn the_workspace_preference_mutes_and_hides_detail() {
    let mut center = NotificationCenter::default();
    let mut at = 0;
    let mut apply = |id: &str, kind: &str, prefs: &str| {
        at += 20_000;
        let body = feed(&item(id, kind, "/a/abc", "secret"), prefs);
        center.apply("i1", ORIGIN, parse_feed(&body).unwrap(), at, false)
    };
    let prefs = |interrupt: &str, detail: bool| {
        format!(r#","notifications":{{"interrupt":"{interrupt}","lockScreenDetail":{detail}}}"#)
    };
    apply("0", "ask", "");
    assert!(apply("1", "ask", &prefs("none", true)).is_none());
    assert!(apply("2", "reply", &prefs("mentions", true)).is_none());
    let hidden = apply("3", "mention", &prefs("mentions", false)).unwrap();
    assert_eq!(
        (hidden.title.as_str(), hidden.body.as_str()),
        ("Open Artifacts", "New mention")
    );
}

fn two_instances() -> (AppState, String, String) {
    let mut s = AppState::default_demo();
    clean(&mut s);
    let ids: Vec<(String, String)> = s
        .registry
        .instances
        .iter()
        .map(|i| (i.instance_id.clone(), i.origin.clone()))
        .collect();
    let active = s.registry.active_instance_id.clone().unwrap();
    let (other, origin) = ids.into_iter().find(|(id, _)| *id != active).unwrap();
    (s, other, origin)
}

#[test]
fn a_feed_item_posts_and_its_click_switches_to_the_artifact() {
    let (mut s, other, origin) = two_instances();
    let posted = Arc::new(MemoryNotifications::default());
    s.feed.backend = posted.clone();
    s.apply_desktop_feed(&other, 200, &feed("", ""), 0, true);
    s.apply_desktop_feed(
        &other,
        200,
        &feed(&item("9", "ask", "/a/abc?thread=t", "Go?"), ""),
        20_000,
        true,
    );
    let alerts = posted.posted();
    assert_eq!(alerts.len(), 1);

    s.screen = DesktopScreen::Settings;
    assert!(!s.open_notification(&other, "https://evil.example/a/abc"));
    assert!(!s.open_notification("missing", &alerts[0].url));
    assert_eq!(s.screen, DesktopScreen::Settings);
    assert!(s.open_notification(&other, &alerts[0].url));
    assert_eq!(s.screen, DesktopScreen::Workspace);
    assert_eq!(
        s.registry.active_instance_id.as_deref(),
        Some(other.as_str())
    );
    let tab = s.tab_managers[&other].active_tab();
    assert_eq!(tab.url, format!("{origin}/a/abc?thread=t"));
}

#[test]
fn tray_actions_switch_open_and_guard_quit() {
    assert_eq!(
        TrayAction::parse("switch:abc"),
        Some(TrayAction::Switch("abc".into()))
    );
    assert_eq!(
        TrayAction::parse("open:settings"),
        Some(TrayAction::Settings)
    );
    assert_eq!(
        TrayAction::parse("open:quick_capture"),
        Some(TrayAction::QuickCapture)
    );
    assert_eq!(TrayAction::parse("quit"), Some(TrayAction::Quit));
    assert_eq!(TrayAction::parse("rm -rf"), None);

    let (s, other, _) = two_instances();
    for entry in TrayMenuModel::from_state(&s).entries {
        if let TrayMenuEntry::Action { id, .. } = entry {
            assert!(TrayAction::parse(&id).is_some(), "{id}");
        }
    }
    let mut rt = runtime(s, (1280.0, 800.0));
    rt.update(|s: &mut AppState, tx: &mut Tx| {
        apply_tray_action(s, TrayAction::Switch(other.clone()), tx);
        assert_eq!(
            s.registry.active_instance_id.as_deref(),
            Some(other.as_str())
        );
        apply_tray_action(s, TrayAction::Settings, tx);
        assert_eq!(s.screen, DesktopScreen::Settings);
        apply_tray_action(s, TrayAction::QuickCapture, tx);
        assert!(s.quick_open);
        let tm = s.tab_managers.get_mut(&other).unwrap();
        let url = format!("{}/a/abc", tm.instance_origin);
        let tab = tm.open_tab(&url, None).unwrap();
        tm.mark_tab_dirty(&tab.id, true);
        apply_tray_action(s, TrayAction::Quit, tx);
        assert!(s.quit_prompt.is_some());
    });
}

#[test]
fn app_menu_lists_the_shipped_accelerators() {
    for mac in [true, false] {
        let model = app_menu_model(mac);
        let find = |action: MenuAction| model.iter().find(|e| e.action == action).unwrap();
        for (action, menu, keys) in [
            (MenuAction::NewTab, "File", "mod+t"),
            (MenuAction::CloseTab, "File", "mod+w"),
            (MenuAction::QuickOpen, "File", "mod+k"),
            (MenuAction::Find, "Edit", "mod+f"),
            (MenuAction::Reload, "View", "mod+r"),
            (MenuAction::Back, "View", "mod+["),
            (MenuAction::Forward, "View", "mod+]"),
            (MenuAction::Settings, "File", "mod+,"),
            (MenuAction::Quit, "File", "mod+q"),
        ] {
            let entry = find(action);
            assert_eq!(
                (entry.menu, entry.accelerator),
                (menu, Some(keys)),
                "{action:?}"
            );
            assert!(keys.parse::<rune::Shortcut>().is_ok(), "{keys}");
        }
        assert_eq!(find(MenuAction::CheckUpdates).menu, "Help");
        assert_eq!(find(MenuAction::ShowLogs).menu, "Help");
    }
}

fn press(rt: &mut Runtime<AppState>, key: Key, shift: bool) {
    rt.update(|s: &mut AppState, tx: &mut Tx| {
        let mods = rune::Mods {
            shift,
            ..rune::Mods::default()
        };
        assert!(crate::desktop::on_key(s, &rune::KeyEvent { key, mods }, tx));
    });
}

#[test]
fn new_tab_and_reload_keys_act_on_the_active_workspace() {
    let mut s = AppState::default_demo();
    let id = s.registry.active_instance_id.clone().unwrap();
    let before = s.tab_managers[&id].tabs().len();
    s.screen = DesktopScreen::Settings;
    headless_webview(&mut s, "");
    let mut rt = runtime(s, (1280.0, 800.0));
    press(&mut rt, Key::Command('t'), false);
    assert_eq!(rt.state.screen, DesktopScreen::Workspace);
    assert_eq!(rt.state.tab_managers[&id].tabs().len(), before + 1);
    press(&mut rt, Key::Command('r'), false);
    let scripts = rt.state.webview_host.backend().evaluated_scripts();
    assert!(
        scripts.iter().any(|s| s == "location.reload()"),
        "{scripts:?}"
    );
}

#[test]
fn find_queries_reach_the_webview_and_escape_clears_them() {
    let mut s = scene("workspace-light");
    headless_webview(&mut s, "Open the plan, then open the page. Keep it open.");
    let mut rt = runtime(s, (1280.0, 800.0));
    press(&mut rt, Key::Command('f'), false);
    rt.update(|s: &mut AppState, _| {
        s.find_query.replace_text("open");
        s.recompute_find_matches();
    });
    let total = rt.state.find_total_matches;
    assert!(total > 1, "{total}");
    assert_eq!(rt.state.find_active_match, 1);
    rt.update(|s: &mut AppState, _| s.find_next());
    assert_eq!(rt.state.find_active_match, 2);
    press(&mut rt, Key::Enter, true);
    assert_eq!(rt.state.find_active_match, 1);
    rt.update(|s: &mut AppState, _| s.find_prev());
    assert_eq!(rt.state.find_active_match, total);
    press(&mut rt, Key::Escape, false);
    assert!(!rt.state.find_open);
    assert_eq!(rt.state.find_total_matches, 0);

    // Reopening restores the last term.
    press(&mut rt, Key::Command('f'), false);
    assert_eq!(rt.state.find_query.text, "open");
    assert_eq!(rt.state.find_total_matches, total);
    rt.update(|s: &mut AppState, _| s.clear_find());
    assert_eq!(rt.state.find_query.text, "");
    assert_eq!(rt.state.find_total_matches, 0);
}

#[test]
fn native_find_script_quotes_the_query() {
    let script = crate::webview_platform::find_script("\"); alert(1); (\"</script>", false);
    assert_eq!(
        script,
        r#"window.find("\"); alert(1); (\"</script>",false,true,true)"#
    );
}
