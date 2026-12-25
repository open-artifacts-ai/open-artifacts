//! Open Artifacts Desktop: Native Rune Shell (Phase 1 alongside Electron).
//!
//! Run interactively:
//!   cargo run --manifest-path apps/desktop-rune/Cargo.toml
//!
//! Headless PNG + element-tree verification (no display server required):
//!   cargo run --manifest-path apps/desktop-rune/Cargo.toml -- \
//!     --snap shots/workspace-light.png --tree shots/workspace-light.json \
//!     --scene workspace-light --size 1280x800 --scale 2

#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use open_artifacts_desktop_rune::origins::DEEP_LINK_SCHEME;
use open_artifacts_desktop_rune::state::{APP_ID, AppState, SECONDARY_WINDOW_KEY};
use open_artifacts_desktop_rune::theme::TITLEBAR_HEIGHT;
use open_artifacts_desktop_rune::{desktop, ui};
use rune::{App, AppSpec, SharedWindowSpec, Titlebar, Tray, WindowHandle};

type SceneEntry = (&'static str, fn(&mut AppState));

const SCENES: &[SceneEntry] = &[
    ("workspace-light", |s| s.apply_scene("workspace-light")),
    ("workspace-dark", |s| s.apply_scene("workspace-dark")),
    ("switcher-light", |s| s.apply_scene("switcher-light")),
    ("switcher-dark", |s| s.apply_scene("switcher-dark")),
    ("settings-instances", |s| {
        s.apply_scene("settings-instances")
    }),
    ("settings-dark", |s| s.apply_scene("settings-dark")),
    ("dialog-add", |s| s.apply_scene("dialog-add")),
    ("dialog-remove-blocked", |s| {
        s.apply_scene("dialog-remove-blocked")
    }),
    ("quick-open", |s| s.apply_scene("quick-open")),
    ("find-bar", |s| s.apply_scene("find-bar")),
    ("tab-overflow", |s| s.apply_scene("tab-overflow")),
    ("quit-guard", |s| s.apply_scene("quit-guard")),
    ("signin", |s| s.apply_scene("signin")),
    ("tray", |s| s.apply_scene("tray")),
    ("tab-failed", |s| s.apply_scene("tab-failed")),
    ("update-ready", |s| s.apply_scene("update-ready")),
    ("workspace-debug", |s| s.apply_scene("workspace-debug")),
];

fn main() {
    rune::handoff::Handoff::new().init();

    let headless = rune::is_headless();
    rune::set_app_id(APP_ID);
    rune::url_schemes([DEEP_LINK_SCHEME]);

    if !headless {
        rune::prewarm_gpu();
        if !rune::single_instance(APP_ID) {
            return;
        }
        desktop::register_notifications();
    }

    let spec = AppSpec::<AppState> {
        min_size: Some((390.0, 540.0)),
        on_key: Some(desktop::on_key),
        scenes: SCENES,
        ..AppSpec::new(
            "Open Artifacts",
            (1200.0, 820.0),
            AppState::default_demo,
            ui::view,
        )
    };

    let base = App::new(spec)
        .titlebar(Titlebar::new(TITLEBAR_HEIGHT))
        .keep_running()
        .release_gpu_when_closed()
        .on_close_request(desktop::on_close_request)
        .on_quit_request_with_reason(desktop::on_quit_request)
        .on_open_url(desktop::on_open_url);

    let mut app = desktop::native_menu_items()
        .into_iter()
        .fold(base, App::menu_item);

    let sec_spec = SharedWindowSpec::new(
        SECONDARY_WINDOW_KEY,
        "Open Artifacts (Pinned Instance)",
        (1040.0, 720.0),
        ui::view,
    )
    .min_size((390.0, 540.0))
    .titlebar(Titlebar::new(TITLEBAR_HEIGHT))
    .keep_running()
    .on_key(desktop::on_key)
    .on_close_request(desktop::on_close_request);

    let secondary_handle = app.shared_window(sec_spec);
    let app_handle = app.handle();

    let tray_slot: Arc<Mutex<Option<Tray>>> = Arc::new(Mutex::new(None));
    let ready_once = Arc::new(AtomicBool::new(false));

    let init_handle = app_handle.clone();
    let init_secondary = secondary_handle.clone();
    let ready_handle = app_handle.clone();
    let ready_tray = Arc::clone(&tray_slot);

    app.init(move || {
        let mut s = AppState::default_demo();
        s.credentials = open_artifacts_desktop_rune::credentials::InstanceCredentialStore::system();
        s.app_handle = Some(init_handle);
        s.secondary_window = Some(init_secondary);
        s
    })
    .on_ready(move |_: &WindowHandle| {
        rune::handoff::signal_ready();
        if !headless && !ready_once.swap(true, Ordering::AcqRel) {
            desktop::install_tray(ready_handle.clone(), Arc::clone(&ready_tray));
            ready_handle.update(|s: &mut AppState, _| {
                desktop::spawn_bus_probe(s);
            });
        }
    })
    .run();

    drop(tray_slot.lock().unwrap_or_else(|e| e.into_inner()).take());
}
