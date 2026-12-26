//! OS shell integrations: native application menus, cross-platform keyboard shortcuts,
//! system tray (`Tray::new`), `rune_notify` notifications, deep links, close/quit guards,
//! and off-UI-thread `oa-bus` daemon probing.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use rune::{
    AppHandle, CloseResponse, Key, KeyEvent, MenuItem, QuitReason, QuitResponse, Shortcut, Tray,
    TrayEvent, TrayIcon, TrayItem, TraySpec, Tx,
};
use rune_notify::Identity;

use crate::auth::{DesktopHandoffLink, exchange_desktop_handoff_code, loopback_http_client};
use crate::bus_bridge::probe_bus_home;
use crate::bus_bridge::{
    BoundedRunError, bounded_run_channel, installed_helper_spec, run_bounded_command,
};
use crate::folder_poller::{FolderPoller, MAX_BACKOFF, POLL_INTERVAL};
use crate::folder_sync::{FolderSyncEngine, default_data_dir};
use crate::folder_watcher::FolderWatcher;
use crate::memory_bootstrap::{
    DISTILL_TIMEOUT, DistillOutcome, RECEIPT_TIMEOUT, ReceiptOutcome, SCAN_STDOUT_MAX_BYTES,
    SCAN_TIMEOUT, ScanError, authorized_request, classify_distill, classify_receipt,
    detect_local_sources, parse_desktop_flags, parse_scan_output, scan_args,
};
use crate::single_instance::{
    SingleInstanceIpcServer, SingleInstanceMessage, default_single_instance_dir,
};
use crate::state::{
    APP_ID, AppState, DeferredAction, DesktopScreen, QuitPromptKind, SettingsSection,
};
use crate::sync_transport::{FolderWorker, HttpsFolderUploader};

fn with_shortcut(item: MenuItem<AppState>, accel: &str) -> MenuItem<AppState> {
    match accel.parse::<Shortcut>() {
        Ok(shortcut) => item.key_equivalent(shortcut),
        Err(_) => item,
    }
}

pub fn native_menu_items() -> Vec<MenuItem<AppState>> {
    vec![
        with_shortcut(
            MenuItem::new("Quick Open…", |s: &mut AppState, _tx: &mut Tx| {
                s.open_quick_open();
            })
            .id("file-quick-open")
            .menu("File"),
            "mod+k",
        ),
        with_shortcut(
            MenuItem::new("Find in Page…", |s: &mut AppState, _tx: &mut Tx| {
                s.toggle_find_bar();
            })
            .id("edit-find")
            .menu("Edit"),
            "mod+f",
        ),
        with_shortcut(
            MenuItem::new("Settings…", |s: &mut AppState, _tx: &mut Tx| {
                s.end_workspace_switch();
                s.dismiss_all_overlays();
                s.screen = DesktopScreen::Settings;
                s.settings_section = SettingsSection::Instances;
            })
            .id("app-settings")
            .menu("File"),
            "mod+,",
        ),
        with_shortcut(
            MenuItem::new("Presenter View", |s: &mut AppState, tx: &mut Tx| {
                if !AppState::is_secondary_window(tx.window_key()) {
                    s.request_presenter();
                }
            })
            .id("presenter")
            .menu("Presentation"),
            "mod+shift+p",
        ),
        MenuItem::separator().menu("File"),
        with_shortcut(
            MenuItem::new("Close Tab", |s: &mut AppState, tx: &mut Tx| {
                s.close_in_window(tx.window_key());
            })
            .id("file-close-tab")
            .menu("File"),
            "mod+w",
        ),
        with_shortcut(
            MenuItem::new("Quit Open Artifacts", |s: &mut AppState, tx: &mut Tx| {
                request_quit(s, tx);
            })
            .id("file-quit")
            .menu("File"),
            "mod+q",
        ),
    ]
}

/// Cross-platform keyboard shortcuts (also covers Linux where native menu bars are unsupported).
pub fn on_key(s: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let wk = tx.window_key();
    match ev.key {
        Key::Escape => {
            if s.showing_switch_card() {
                s.cancel_switch_workspace();
                return true;
            }
            if s.instance_dialog.is_some()
                || s.quick_open
                || s.find_open
                || s.instance_menu_open
                || s.overflow_open
                || s.helper_open
                || s.quit_prompt.is_some()
                || s.folder_stop_confirm.is_some()
                || s.pending_handoff.is_some()
            {
                s.dismiss_all_overlays();
                return true;
            }
            false
        }
        Key::Command('p' | 'P') if ev.mods.shift && !AppState::is_secondary_window(wk) => {
            s.request_presenter();
            true
        }
        Key::Command('k') => {
            s.open_quick_open();
            true
        }
        Key::Command('f') => {
            s.toggle_find_bar();
            true
        }
        Key::Command(',') => {
            s.end_workspace_switch();
            s.dismiss_all_overlays();
            s.screen = DesktopScreen::Settings;
            s.settings_section = SettingsSection::Instances;
            true
        }
        Key::Command('[') => {
            s.navigate_history(wk, false);
            true
        }
        Key::Command(']') => {
            s.navigate_history(wk, true);
            true
        }
        Key::Command('w') => {
            s.close_in_window(wk);
            true
        }
        Key::Command('q') => {
            request_quit(s, tx);
            true
        }
        _ => false,
    }
}

pub fn request_quit(s: &mut AppState, tx: &mut Tx) {
    if s.defer_until_scanned(DeferredAction::Quit) {
        return;
    }
    finish_quit(s, tx);
}

/// Quits, or shows what is still unsaved, from the folder counts already in hand.
pub fn finish_quit(s: &mut AppState, tx: &mut Tx) {
    let dirty = s.all_dirty_tabs();
    if dirty.is_empty() && s.pending_folder_changes() == 0 {
        s.memory.cancel_scan();
        s.folder_sync.cancel_all_uploads();
        s.folder_watcher = None;
        s.folder_poller = None;
        s.quit_cleared = true;
        tx.quit();
    } else {
        s.dismiss_all_overlays();
        s.quit_prompt = Some((QuitPromptKind::QuitApp, dirty));
    }
}

pub fn on_close_request(s: &mut AppState, tx: &mut Tx) -> CloseResponse {
    let wk = tx.window_key();
    if let Some(tm) = s.tabs_for_window(wk)
        && let crate::tabs::QuitGuardDecision::Prompt(dirty) = tm.request_quit(None)
    {
        s.dismiss_all_overlays();
        s.quit_prompt = Some((QuitPromptKind::CloseWindow, dirty));
        return CloseResponse::Defer;
    }
    CloseResponse::Close
}

pub fn on_presenter_close(s: &mut AppState, _tx: &mut Tx) -> CloseResponse {
    s.presenter_closed_by_user();
    CloseResponse::Close
}

/// Starts the folder worker with the HTTPS uploader and loads the registry through it.
pub fn start_folder_sync(s: &mut AppState, handle: AppHandle<AppState>) {
    s.folder_uploader = Arc::new(HttpsFolderUploader::new(s.allow_dev_http));
    let changes = handle.clone();
    s.folder_watcher = FolderWatcher::spawn(move |folder_id| {
        changes.update(move |s: &mut AppState, _| s.folder_changed_on_disk(&folder_id));
    });
    let polls = handle.clone();
    s.folder_poller = FolderPoller::spawn(POLL_INTERVAL, MAX_BACKOFF, move |folder_id| {
        polls.update(move |s: &mut AppState, _| s.poll_folder(&folder_id));
    });
    s.folder_worker = FolderWorker::spawn(Arc::clone(&s.folder_uploader), move |done| {
        handle.update(move |s: &mut AppState, tx: &mut Tx| {
            s.apply_folder_done(done, Some(tx));
        });
    });
    s.load_synced_folders(match default_data_dir() {
        Some(dir) => FolderSyncEngine::open(&dir),
        None => FolderSyncEngine::in_memory(),
    });
}

pub fn on_quit_request(s: &mut AppState, reason: QuitReason, _tx: &mut Tx) -> QuitResponse {
    if reason == QuitReason::SessionEnd {
        s.memory.cancel_scan();
        s.folder_sync.cancel_all_uploads();
        s.folder_watcher = None;
        s.folder_poller = None;
        return QuitResponse::Quit;
    }
    if std::mem::take(&mut s.quit_cleared) {
        s.memory.cancel_scan();
        s.folder_sync.cancel_all_uploads();
        s.folder_watcher = None;
        s.folder_poller = None;
        return QuitResponse::Quit;
    }
    if s.defer_until_scanned(DeferredAction::Quit) {
        return QuitResponse::Defer;
    }
    let dirty = s.all_dirty_tabs();
    if dirty.is_empty() && s.pending_folder_changes() == 0 {
        s.memory.cancel_scan();
        s.folder_sync.cancel_all_uploads();
        s.folder_watcher = None;
        s.folder_poller = None;
        QuitResponse::Quit
    } else {
        s.dismiss_all_overlays();
        s.quit_prompt = Some((QuitPromptKind::QuitApp, dirty));
        QuitResponse::Defer
    }
}

pub fn on_open_url(s: &mut AppState, url: &str, _tx: &mut Tx) {
    let _ = s.handle_deep_link(url);
}

pub fn register_notifications() {
    let identity = Identity::new(APP_ID, "Open Artifacts").activation("open-artifacts");
    let _ = rune_notify::register(&identity);
}

/// Spawns an off-UI-thread probe against the local `oa-bus` daemon (Unix socket or
/// HMAC-authenticated Windows named pipe loaded from `bus_home/pipe-secret`).
pub fn spawn_bus_probe(s: &mut AppState) {
    let Some(handle) = s.app_handle.clone() else {
        return;
    };
    let Some(bus_home) = s.bus_home.clone() else {
        return;
    };
    let _ = rune::task::spawn("oa-bus-probe", move || {
        let status = probe_bus_home(&bus_home, Duration::from_millis(1200));
        handle.update(move |s: &mut AppState, _| {
            s.apply_bus_probe(status);
        });
    });
}

/// Refreshes the workspace's import flags off the UI thread.
pub fn refresh_memory_flags(s: &mut AppState) {
    let Some(handle) = s.app_handle.clone() else {
        return;
    };
    let Some(session) = s.memory_session() else {
        return;
    };
    let epoch = s.memory.epoch();
    let _ = rune::task::spawn("oa-memory-flags", move || {
        let (status, body) = authorized_request(&session, "/api/v1/me", None, RECEIPT_TIMEOUT);
        handle.update(move |s: &mut AppState, _| {
            if let Some(flags) = parse_desktop_flags(status, &body)
                && s.memory.epoch() == epoch
            {
                s.memory.flags = flags;
            }
        });
    });
}

/// Metadata-only check of local AI apps.
pub fn load_memory_sources(s: &mut AppState) {
    let ticket = s.memory.begin_detect();
    let days = s.memory.since_days;
    let Some(handle) = s.app_handle.clone() else {
        return;
    };
    let _ = rune::task::spawn("oa-memory-detect", move || {
        let env: BTreeMap<String, String> = std::env::vars().collect();
        let home = env.get("HOME").or_else(|| env.get("USERPROFILE"));
        let sources = home.map_or_else(Vec::new, |home| {
            detect_local_sources(Path::new(home), &env, days, SystemTime::now())
        });
        handle.update(move |s: &mut AppState, _| s.memory.apply_detect(ticket, sources));
    });
}

/// Runs `oa-bus scan --memories` through the Desktop-installed helper.
pub fn start_memory_scan(s: &mut AppState) {
    let Some(job) = s.memory.begin_scan() else {
        return;
    };
    let (Some(handle), Some(bus_home)) = (s.app_handle.clone(), s.bus_home.clone()) else {
        s.memory.apply_scan(job.ticket, Err(ScanError::Failed));
        return;
    };
    let (cancel, waiter) = bounded_run_channel();
    s.memory.set_scan_cancel(cancel);
    let _ = rune::task::spawn("oa-memory-scan", move || {
        let env: BTreeMap<String, String> = std::env::vars().collect();
        let args = scan_args(&job.harnesses, job.since_days, job.transcripts_only);
        let result = installed_helper_spec(&bus_home, &args, &env)
            .map_err(|_| ScanError::Failed)
            .and_then(|spec| {
                run_bounded_command(
                    &spec,
                    &bus_home,
                    SCAN_STDOUT_MAX_BYTES,
                    SCAN_TIMEOUT,
                    waiter,
                )
                .map_err(|err| match err {
                    BoundedRunError::Cancelled => ScanError::Cancelled,
                    _ => ScanError::Failed,
                })
            })
            .and_then(|out| parse_scan_output(&out));
        handle.update(move |s: &mut AppState, _| s.memory.apply_scan(job.ticket, result));
    });
}

/// Sends the kept excerpts once, with a fresh idempotency key.
pub fn submit_memory_import(s: &mut AppState) {
    let Some(session) = s.memory_session() else {
        return;
    };
    let Some(job) = s.memory.begin_submit() else {
        return;
    };
    let Some(handle) = s.app_handle.clone() else {
        s.memory
            .apply_distill(job.ticket, DistillOutcome::ProcessingUnavailable);
        return;
    };
    let _ = rune::task::spawn("oa-memory-distill", move || {
        let (status, body) = authorized_request(
            &session,
            "/api/v1/memory/proposals/distill",
            Some((&job.body, &job.receipt_id)),
            DISTILL_TIMEOUT,
        );
        let outcome = classify_distill(status, &body);
        handle.update(move |s: &mut AppState, _| s.memory.apply_distill(job.ticket, outcome));
    });
}

/// Reads the receipt status; never re-sends excerpts.
pub fn check_memory_receipt(s: &mut AppState) {
    let Some(session) = s.memory_session() else {
        return;
    };
    let Some(job) = s.memory.begin_check() else {
        return;
    };
    let Some(handle) = s.app_handle.clone() else {
        s.memory
            .apply_receipt(job.ticket, ReceiptOutcome::Unavailable);
        return;
    };
    let _ = rune::task::spawn("oa-memory-receipt", move || {
        // Receipt ids are `[A-Za-z0-9._:-]`, safe as a path segment.
        let path = format!("/api/v1/memory/proposals/distill/{}", job.receipt_id);
        let (status, body) = authorized_request(&session, &path, None, RECEIPT_TIMEOUT);
        let outcome = classify_receipt(status, &body);
        handle.update(move |s: &mut AppState, _| s.memory.apply_receipt(job.ticket, outcome));
    });
}

/// Launches a single-use loopback browser sign-in flow off the UI thread.
pub fn start_loopback_browser_signin(s: &mut AppState, tx: &mut Tx) -> bool {
    let raw = s.signin_input.text.trim().to_owned();
    let candidate = if !raw.contains('.') && !raw.contains("://") && !raw.is_empty() {
        format!("https://{raw}.open-artifacts.app")
    } else {
        raw
    };
    let origin = match crate::origins::validate_canonical_instance_origin(
        &candidate,
        crate::origins::ValidateCanonicalOriginOptions {
            allow_dev_http: s.allow_dev_http,
            allow_bare_host: true,
        },
    ) {
        Ok(o) => o,
        Err(err) => {
            s.signin_error = Some(err.0);
            return false;
        }
    };

    let Some(handle) = s.app_handle.clone() else {
        return s.submit_signin_workspace();
    };

    let consumed = Arc::new(Mutex::new(s.consumed_auth_states.clone()));
    let server = match crate::auth::LoopbackOAuthServer::start(
        &origin,
        s.allow_dev_http,
        crate::auth::DEFAULT_AUTH_TTL_MS,
        consumed,
    ) {
        Ok(srv) => srv,
        Err(err) => {
            s.signin_error = Some(err.user_message().into());
            return false;
        }
    };

    if let Some(prev_cancel) = s.pending_auth_cancel.take() {
        prev_cancel.cancel();
    }

    let authorize_url = server.authorize_url().to_owned();
    let cancel_handle = server.cancel_handle();
    s.signin_error = None;
    s.signin_waiting_origin = Some(origin.clone());
    s.pending_auth_cancel = Some(cancel_handle);
    s.pending_auth = Some(crate::auth::PendingAuthSession {
        handoff: server.handoff.clone(),
        target_instance_id: s
            .registry
            .get_by_origin(
                &origin,
                crate::origins::NormalizeOriginOptions {
                    allow_dev_http: s.allow_dev_http,
                },
            )
            .map(|inst| inst.instance_id.clone()),
        allow_dev_http: s.allow_dev_http,
    });
    s.status_line = format!("Opened browser sign-in for {origin}");
    let _ = tx.open_url_redacted(&authorize_url);

    let handoff_state = server.handoff.state.clone();
    let _ = rune::task::spawn("oa-oauth-loopback-wait", move || {
        let outcome =
            server.wait_for_callback(Duration::from_millis(crate::auth::DEFAULT_AUTH_TTL_MS));
        handle.update(move |state: &mut AppState, _| {
            state.apply_loopback_auth_outcome(&handoff_state, outcome);
        });
    });
    true
}

/// Checks for staged desktop updates off the UI thread via `rune-update` (`ElectronYamlFeed`).
pub fn spawn_update_check(s: &mut AppState) {
    let Some(handle) = s.app_handle.clone() else {
        return;
    };
    s.update_state = crate::state::UpdateBannerState::Checking;
    let _ = rune::task::spawn("oa-update-check", move || {
        let mut controller =
            crate::updater::DesktopUpdateController::production(env!("CARGO_PKG_VERSION"));
        let _ = controller.check_and_stage_default(None);
        let next_banner = controller.banner_state();
        handle.update(move |state: &mut AppState, _| {
            state.update_state = next_banner;
        });
    });
}

/// Exchanges a confirmed `open-artifacts://handoff` single-use code off the UI thread
/// (`POST <origin>/auth/desktop/token`, `grant_type=handoff_code`) and transitions cleanly to
/// the 3-step Desktop-first onboarding screen (`#5851` / `#5898`).
pub fn spawn_handoff_redemption(s: &mut AppState, link: DesktopHandoffLink) {
    let Some(handle) = s.app_handle.clone() else {
        s.status_line = format!("Handoff ready for {} (headless mode)", link.origin);
        return;
    };
    let allow_dev_http = s.allow_dev_http;
    s.signin_waiting_origin = Some(link.origin.clone());
    s.signin_error = None;
    let _ = rune::task::spawn("oa-handoff-redeem", move || {
        let client = loopback_http_client();
        let outcome = exchange_desktop_handoff_code(&client, &link, allow_dev_http);
        handle.update(move |state: &mut AppState, _| {
            state.signin_waiting_origin = None;
            match outcome {
                Ok(exchange) => {
                    if let Err(err) = state.finish_handoff_exchange(exchange) {
                        state.signin_error = Some(err);
                    }
                }
                Err(err) => {
                    state.signin_error = Some(err.user_message().into());
                }
            }
        });
    });
}

/// Starts the primary process's authenticated single-instance IPC server off the UI thread.
pub fn start_single_instance_ipc(
    handle: AppHandle<AppState>,
    allow_dev_http: bool,
) -> Option<SingleInstanceIpcServer> {
    let ipc_dir = default_single_instance_dir()?;
    SingleInstanceIpcServer::start(&ipc_dir, allow_dev_http, move |msg| {
        handle.open();
        match msg {
            SingleInstanceMessage::Activate => {
                handle.update(|s: &mut AppState, _| {
                    s.status_line = "Focused existing Open Artifacts window".into();
                });
            }
            SingleInstanceMessage::OpenDeepLink(url) => {
                handle.update(move |s: &mut AppState, _| {
                    let _ = s.handle_deep_link(&url);
                });
            }
        }
    })
    .ok()
}

/// Pure, unit-testable projection of `AppState` into native System Tray / Menu Bar entries.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TrayMenuEntry {
    Action { id: String, label: String },
    Separator,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrayMenuModel {
    pub tooltip: String,
    pub entries: Vec<TrayMenuEntry>,
}

impl TrayMenuModel {
    pub fn from_state(s: &AppState) -> Self {
        let mut entries = Vec::new();
        if s.pending_decisions > 0 {
            let noun = if s.pending_decisions == 1 {
                "item needs"
            } else {
                "items need"
            };
            entries.push(TrayMenuEntry::Action {
                id: "open-workspace".into(),
                label: format!("{} {noun} your answer", s.pending_decisions),
            });
            entries.push(TrayMenuEntry::Separator);
        }

        let active_id = s.registry.active_instance_id.as_deref();
        for inst in &s.registry.instances {
            let suffix = if Some(inst.instance_id.as_str()) == active_id {
                " (Current)"
            } else {
                ""
            };
            entries.push(TrayMenuEntry::Action {
                id: format!("switch:{}", inst.instance_id),
                label: format!("{}{} · {}", inst.label, suffix, inst.host()),
            });
        }
        if !s.registry.instances.is_empty() {
            entries.push(TrayMenuEntry::Separator);
        }

        entries.push(TrayMenuEntry::Action {
            id: "open-workspace".into(),
            label: "Open Workspace".into(),
        });
        entries.push(TrayMenuEntry::Action {
            id: "quick-open".into(),
            label: "Quick Open".into(),
        });
        entries.push(TrayMenuEntry::Action {
            id: "settings".into(),
            label: "Settings…".into(),
        });
        entries.push(TrayMenuEntry::Separator);
        entries.push(TrayMenuEntry::Action {
            id: "quit".into(),
            label: "Quit Open Artifacts".into(),
        });

        let tooltip = if s.offline {
            "Open Artifacts Desktop (Offline)".into()
        } else if s.bus_status.live_agent_count > 0 {
            format!(
                "Open Artifacts Desktop ({} live)",
                s.bus_status.live_agent_count
            )
        } else {
            "Open Artifacts Desktop".into()
        };

        Self { tooltip, entries }
    }

    pub fn to_tray_items(&self) -> Vec<TrayItem> {
        self.entries
            .iter()
            .map(|entry| match entry {
                TrayMenuEntry::Action { id, label } => TrayItem::action(id.clone(), label.clone()),
                TrayMenuEntry::Separator => TrayItem::Separator,
            })
            .collect()
    }
}

pub fn install_tray(
    handle: AppHandle<AppState>,
    tray_slot: Arc<Mutex<Option<Tray>>>,
    model: &TrayMenuModel,
) {
    let spec = TraySpec::new(APP_ID, "Open Artifacts", build_oa_tray_icon())
        .tooltip(&model.tooltip)
        .menu(model.to_tray_items());
    if let Ok(tray) = Tray::new(spec, move |ev: TrayEvent| match ev {
        TrayEvent::Activate { token } => {
            if let Some(tok) = token {
                handle.activate(tok);
            } else {
                handle.open();
            }
        }
        TrayEvent::Menu(id) => {
            if let Some(inst_id) = id.strip_prefix("switch:").map(str::to_owned) {
                handle.open();
                handle.update(move |s: &mut AppState, _| {
                    s.switch_instance(&inst_id);
                });
                return;
            }
            match id.as_str() {
                "open-workspace" => {
                    handle.open();
                    handle.update(|s: &mut AppState, _| {
                        s.dismiss_all_overlays();
                        s.screen = DesktopScreen::Workspace;
                    });
                }
                "quick-open" => {
                    handle.open();
                    handle.update(|s: &mut AppState, _| {
                        s.open_quick_open();
                    });
                }
                "settings" => {
                    handle.open();
                    handle.update(|s: &mut AppState, _| {
                        s.dismiss_all_overlays();
                        s.screen = DesktopScreen::Settings;
                        s.settings_section = SettingsSection::Instances;
                    });
                }
                "quit" => handle.quit(),
                _ => {}
            }
        }
        _ => {}
    }) {
        *tray_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(tray);
    }
}

fn build_oa_tray_icon() -> TrayIcon {
    const SIZE: u32 = 32;
    let mut pixels = vec![0u8; (SIZE * SIZE * 4) as usize];
    for y in 0..SIZE {
        for x in 0..SIZE {
            let in_outer = (4..28).contains(&x) && (4..28).contains(&y);
            let in_cut = (9..23).contains(&x) && (9..23).contains(&y);
            let in_center = (12..20).contains(&x) && (12..20).contains(&y);
            let idx = ((y * SIZE + x) * 4) as usize;
            if in_center {
                pixels[idx..idx + 4].copy_from_slice(&[0x23, 0x50, 0xd0, 0xff]);
            } else if in_outer && !in_cut {
                pixels[idx..idx + 4].copy_from_slice(&[0xe9, 0xeb, 0xee, 0xff]);
            }
        }
    }
    TrayIcon::rgba(SIZE, SIZE, pixels)
}
