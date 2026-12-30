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
use std::time::Duration;

use open_artifacts_desktop_rune::origins::DEEP_LINK_SCHEME;
use open_artifacts_desktop_rune::single_instance::{
    ArgvLaunch, SingleInstanceIpcServer, SingleInstanceMessage, classify_launch_args,
    default_single_instance_dir, try_forward_to_primary,
};
use open_artifacts_desktop_rune::state::{APP_ID, AppState, SECONDARY_WINDOW_KEY};
use open_artifacts_desktop_rune::theme::TITLEBAR_HEIGHT;
use open_artifacts_desktop_rune::update_install::RELAUNCH_ENV;
use open_artifacts_desktop_rune::webview::PresenterWindowSpec;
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
    ("tabs-instances-light", |s| {
        s.apply_scene("tabs-instances-light")
    }),
    ("tabs-instances-dark", |s| {
        s.apply_scene("tabs-instances-dark")
    }),
    ("tabs-ai-apps-light", |s| {
        s.apply_scene("tabs-ai-apps-light")
    }),
    ("tabs-ai-apps-dark", |s| s.apply_scene("tabs-ai-apps-dark")),
    ("tabs-synced-folders-light", |s| {
        s.apply_scene("tabs-synced-folders-light")
    }),
    ("tabs-synced-folders-dark", |s| {
        s.apply_scene("tabs-synced-folders-dark")
    }),
    ("tabs-startup-tray-light", |s| {
        s.apply_scene("tabs-startup-tray-light")
    }),
    ("tabs-startup-tray-dark", |s| {
        s.apply_scene("tabs-startup-tray-dark")
    }),
    ("tabs-instances-empty-light", |s| {
        s.apply_scene("tabs-instances-empty-light")
    }),
    ("tabs-instances-empty-dark", |s| {
        s.apply_scene("tabs-instances-empty-dark")
    }),
    ("tabs-updates-light", |s| {
        s.apply_scene("tabs-updates-light")
    }),
    ("tabs-updates-dark", |s| s.apply_scene("tabs-updates-dark")),
    ("tabs-advanced-light", |s| {
        s.apply_scene("tabs-advanced-light")
    }),
    ("tabs-advanced-dark", |s| {
        s.apply_scene("tabs-advanced-dark")
    }),
    ("switch-light", |s| s.apply_scene("switch-light")),
    ("switch-dark", |s| s.apply_scene("switch-dark")),
    ("switch-waiting-light", |s| {
        s.apply_scene("switch-waiting-light")
    }),
    ("switch-waiting-dark", |s| {
        s.apply_scene("switch-waiting-dark")
    }),
    ("switch-error-light", |s| {
        s.apply_scene("switch-error-light")
    }),
    ("switch-error-dark", |s| s.apply_scene("switch-error-dark")),
    ("synced-folders-light", |s| {
        s.apply_scene("synced-folders-light")
    }),
    ("synced-folders-dark", |s| {
        s.apply_scene("synced-folders-dark")
    }),
    ("synced-folders-details-light", |s| {
        s.apply_scene("synced-folders-details-light")
    }),
    ("synced-folders-details-dark", |s| {
        s.apply_scene("synced-folders-details-dark")
    }),
    ("synced-folders-empty-light", |s| {
        s.apply_scene("synced-folders-empty-light")
    }),
    ("synced-folders-empty-dark", |s| {
        s.apply_scene("synced-folders-empty-dark")
    }),
    ("synced-folders-moved-light", |s| {
        s.apply_scene("synced-folders-moved-light")
    }),
    ("synced-folders-moved-dark", |s| {
        s.apply_scene("synced-folders-moved-dark")
    }),
    ("synced-folders-stop-light", |s| {
        s.apply_scene("synced-folders-stop-light")
    }),
    ("synced-folders-stop-dark", |s| {
        s.apply_scene("synced-folders-stop-dark")
    }),
    ("synced-folders-message-light", |s| {
        s.apply_scene("synced-folders-message-light")
    }),
    ("synced-folders-message-dark", |s| {
        s.apply_scene("synced-folders-message-dark")
    }),
    ("synced-folders-quit-light", |s| {
        s.apply_scene("synced-folders-quit-light")
    }),
    ("synced-folders-quit-dark", |s| {
        s.apply_scene("synced-folders-quit-dark")
    }),
    ("signin", |s| s.apply_scene("signin")),
    ("onboarding-handoff", |s| {
        s.apply_scene("onboarding-handoff")
    }),
    ("onboarding-step-2", |s| s.apply_scene("onboarding-step-2")),
    ("onboarding-step-3", |s| s.apply_scene("onboarding-step-3")),
    ("memory-start", |s| s.apply_scene("memory-start")),
    ("memory-start-dark", |s| s.apply_scene("memory-start-dark")),
    ("memory-preview", |s| s.apply_scene("memory-preview")),
    ("memory-preview-dark", |s| {
        s.apply_scene("memory-preview-dark")
    }),
    ("memory-scanning", |s| s.apply_scene("memory-scanning")),
    ("memory-ready", |s| s.apply_scene("memory-ready")),
    ("settings-appearance", |s| {
        s.apply_scene("settings-appearance")
    }),
    ("settings-appearance-dark", |s| {
        s.apply_scene("settings-appearance-dark")
    }),
    ("settings-appearance-error", |s| {
        s.apply_scene("settings-appearance-error")
    }),
    ("tray", |s| s.apply_scene("tray")),
    ("tab-failed", |s| s.apply_scene("tab-failed")),
    ("update-ready", |s| s.apply_scene("update-ready")),
    ("updates-available-light", |s| {
        s.apply_scene("updates-available-light")
    }),
    ("updates-available-dark", |s| {
        s.apply_scene("updates-available-dark")
    }),
    ("updates-verifying-light", |s| {
        s.apply_scene("updates-verifying-light")
    }),
    ("updates-verifying-dark", |s| {
        s.apply_scene("updates-verifying-dark")
    }),
    ("updates-install-error-light", |s| {
        s.apply_scene("updates-install-error-light")
    }),
    ("updates-install-error-dark", |s| {
        s.apply_scene("updates-install-error-dark")
    }),
    ("update-card-ready-light", |s| {
        s.apply_scene("update-card-ready-light")
    }),
    ("update-card-ready-dark", |s| {
        s.apply_scene("update-card-ready-dark")
    }),
    ("update-card-downloading-light", |s| {
        s.apply_scene("update-card-downloading-light")
    }),
    ("update-card-downloading-dark", |s| {
        s.apply_scene("update-card-downloading-dark")
    }),
    ("find-count-light", |s| s.apply_scene("find-count-light")),
    ("find-count-dark", |s| s.apply_scene("find-count-dark")),
    ("find-nocount-light", |s| {
        s.apply_scene("find-nocount-light")
    }),
    ("find-nocount-dark", |s| s.apply_scene("find-nocount-dark")),
    ("updates-downloading-light", |s| {
        s.apply_scene("updates-downloading-light")
    }),
    ("updates-downloading-dark", |s| {
        s.apply_scene("updates-downloading-dark")
    }),
    ("updates-ready-light", |s| {
        s.apply_scene("updates-ready-light")
    }),
    ("updates-ready-dark", |s| {
        s.apply_scene("updates-ready-dark")
    }),
    ("updates-error-light", |s| {
        s.apply_scene("updates-error-light")
    }),
    ("updates-error-dark", |s| {
        s.apply_scene("updates-error-dark")
    }),
    ("workspace-debug", |s| s.apply_scene("workspace-debug")),
];

fn main() {
    rune::handoff::Handoff::new().init();

    let headless = rune::is_headless();
    rune::set_app_id(APP_ID);
    rune::url_schemes([DEEP_LINK_SCHEME]);
    let launch_argv = classify_launch_args(std::env::args(), false);
    let launch_deep_link = match &launch_argv {
        ArgvLaunch::DeepLink(url) => Some(url.clone()),
        ArgvLaunch::Plain | ArgvLaunch::RejectedProtocol => None,
    };

    if !headless {
        rune::prewarm_gpu();
        let mut primary = rune::single_instance(APP_ID);
        if std::env::var_os(RELAUNCH_ENV).is_some() {
            // Up to 10 s for the app that started this one to exit.
            for _ in 0..100 {
                if primary {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
                primary = rune::single_instance(APP_ID);
            }
        }
        if !primary {
            if let Some(ipc_dir) = default_single_instance_dir() {
                let message = match launch_argv {
                    ArgvLaunch::DeepLink(url) => Some(SingleInstanceMessage::OpenDeepLink(url)),
                    ArgvLaunch::Plain => Some(SingleInstanceMessage::Activate),
                    ArgvLaunch::RejectedProtocol => None,
                };
                if let Some(message) = message {
                    let _ = try_forward_to_primary(
                        &ipc_dir,
                        &message,
                        false,
                        Duration::from_millis(1200),
                    );
                }
            }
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
    let presenter_spec = SharedWindowSpec::new(
        PresenterWindowSpec::KEY,
        PresenterWindowSpec::TITLE,
        PresenterWindowSpec::SIZE,
        ui::view,
    )
    .min_size(PresenterWindowSpec::MIN_SIZE)
    .keep_running()
    .on_close_request(desktop::on_presenter_close);
    let presenter_handle = app.shared_window(presenter_spec);
    let app_handle = app.handle();

    let tray_slot: Arc<Mutex<Option<Tray>>> = Arc::new(Mutex::new(None));
    let ipc_slot: Arc<Mutex<Option<SingleInstanceIpcServer>>> = Arc::new(Mutex::new(None));
    let ready_once = Arc::new(AtomicBool::new(false));

    let init_handle = app_handle.clone();
    let init_secondary = secondary_handle.clone();
    let init_presenter = presenter_handle.clone();
    let ready_handle = app_handle.clone();
    let ready_tray = Arc::clone(&tray_slot);
    let ready_ipc = Arc::clone(&ipc_slot);
    let ready_launch_url = Arc::new(Mutex::new(launch_deep_link));

    // Before the loop starts, so a click that launched the app is not lost.
    if !headless {
        desktop::route_notification_clicks(app_handle.clone());
    }

    app.init(move || {
        let mut s = AppState::default_demo();
        s.credentials = open_artifacts_desktop_rune::credentials::InstanceCredentialStore::system();
        s.app_handle = Some(init_handle);
        s.secondary_window = Some(init_secondary);
        s.presenter_window = Some(init_presenter);
        // The demo folders are scene data; the real app loads only registered ones, once
        // it is running and can take the worker's results.
        if !headless {
            s.folders.clear();
        }
        s
    })
    .on_ready(move |_: &WindowHandle| {
        rune::handoff::signal_ready();
        if !headless && !ready_once.swap(true, Ordering::AcqRel) {
            let tray = Arc::clone(&ready_tray);
            let tray_handle = ready_handle.clone();
            *ready_ipc.lock().unwrap_or_else(|e| e.into_inner()) =
                desktop::start_single_instance_ipc(ready_handle.clone(), false);
            let cold_launch_url = ready_launch_url
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            let worker_handle = ready_handle.clone();
            ready_handle.update(move |s: &mut AppState, _| {
                desktop::install_tray(
                    tray_handle,
                    Arc::clone(&tray),
                    &desktop::TrayMenuModel::from_state(s),
                );
                s.tray = Some(tray);
                desktop::spawn_bus_probe(s);
                desktop::start_folder_sync(s, worker_handle);
                s.start_desktop_feed();
                if let Some(url) = cold_launch_url {
                    let _ = desktop::activate_deep_link(s, &url);
                }
            });
        }
    })
    .run();

    drop(ipc_slot.lock().unwrap_or_else(|e| e.into_inner()).take());
    drop(tray_slot.lock().unwrap_or_else(|e| e.into_inner()).take());
}
