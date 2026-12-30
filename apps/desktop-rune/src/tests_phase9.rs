//! Phase 9: the `Updates` and `Advanced` Settings tabs and the Design polish from PR #5950.

use std::fs;
use std::sync::Arc;

use rune::{Env, Runtime};
use serde_json::{Value, json};

use crate::advanced_actions::{install_cli_tools, mcp_config_json, mcp_url};
use crate::bus_bridge::{BusSpawnSpec, build_bus_spawn_spec};
use crate::state::{AppState, DesktopScreen, InstanceDialogMode, SettingsSection, UpdateCheck};
use crate::tests_phase6::TempDir;
use crate::updater::{DesktopUpdateController, current_target_platform};

const SIZES: [(f32, f32); 2] = [(1280.0, 800.0), (390.0, 844.0)];
const TABS: [&str; 6] = [
    "tabs-instances",
    "tabs-ai-apps",
    "tabs-synced-folders",
    "tabs-startup-tray",
    "tabs-updates",
    "tabs-advanced",
];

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

fn rect(rt: &Runtime<AppState>, key: &str) -> [f32; 4] {
    rt.elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some(key))
        .unwrap_or_else(|| panic!("missing {key}"))
        .rect
}

fn texts(rt: &Runtime<AppState>) -> String {
    rt.elements()
        .into_iter()
        .filter_map(|e| e.text)
        .collect::<Vec<_>>()
        .join("\n")
}

fn origin(s: &AppState) -> String {
    s.active_instance().unwrap().origin.clone()
}

fn copied(rt: &mut Runtime<AppState>) -> String {
    rt.take_copy_request()
        .expect("a clipboard write")
        .content()
        .text()
        .to_owned()
}

fn close(a: f32, b: f32) -> bool {
    (a - b).abs() <= 1.0
}

#[test]
fn six_tabs_in_one_row_and_no_overflow_at_both_widths() {
    for size in SIZES {
        for tab in TABS {
            for theme in ["light", "dark"] {
                let name = format!("{tab}-{theme}");
                let rt = runtime(scene(&name), size);
                let found: Vec<String> = rt
                    .overflow_warnings()
                    .into_iter()
                    .map(|w| w.message)
                    .collect();
                assert!(found.is_empty(), "{name} {size:?}: {found:#?}");
                let tops: Vec<f32> = [
                    "nav-settings-instances",
                    "nav-settings-ai-apps",
                    "nav-settings-folders",
                    "nav-settings-startup",
                    "nav-settings-updates",
                    "nav-settings-advanced",
                ]
                .iter()
                .map(|k| rect(&rt, k)[1])
                .collect();
                assert!(
                    tops.iter().all(|y| close(*y, tops[0])),
                    "{name} {size:?}: {tops:?}"
                );
            }
        }
    }
}

#[test]
fn the_active_tab_is_scrolled_into_view_at_390() {
    for (name, key) in [
        ("tabs-updates-light", "nav-settings-updates"),
        ("tabs-advanced-light", "nav-settings-advanced"),
    ] {
        let rt = runtime(scene(name), (390.0, 844.0));
        let [x, _, w, _] = rect(&rt, key);
        assert!(x >= 0.0 && x + w <= 390.0, "{name}: {x} + {w}");
    }
}

#[test]
fn updates_tab_shows_version_and_every_check_state() {
    let s = scene("tabs-updates-light");
    assert_eq!(s.settings_section, SettingsSection::Updates);
    let rt = runtime(s, SIZES[0]);
    let shown = texts(&rt);
    assert!(shown.contains(&format!("Version {}", env!("CARGO_PKG_VERSION"))));
    assert!(shown.contains("Check for a newer version."));
    assert!(shown.contains("Check for updates"));

    for (state, copy) in [
        (UpdateCheck::Checking, "Checking for updates…"),
        (UpdateCheck::UpToDate, "Up to date."),
        (
            UpdateCheck::Available {
                version: "9.9.9".into(),
            },
            "Version 9.9.9 is available.",
        ),
        (UpdateCheck::Failed, "Update check failed. Try again."),
    ] {
        let mut s = scene("tabs-updates-light");
        s.update_check = state;
        assert!(texts(&runtime(s, SIZES[0])).contains(copy), "{copy}");
    }
}

#[test]
fn check_for_updates_button_runs_the_checker() {
    let mut s = scene("tabs-updates-light");
    s.update_checker = Arc::new(|| UpdateCheck::Available {
        version: "2.0.0".into(),
    });
    let mut rt = runtime(s, SIZES[0]);
    rt.click("settings-check-updates");
    assert_eq!(
        rt.state.update_check,
        UpdateCheck::Available {
            version: "2.0.0".into()
        }
    );
}

#[test]
fn check_only_reads_the_feed_and_downloads_nothing() {
    use rune_update::transport::{HttpRequest, HttpResponse, Transport, TransportError};
    use std::sync::Mutex;

    struct Feed {
        manifest: String,
        seen: Mutex<Vec<String>>,
    }
    impl Transport for Feed {
        fn get(&self, req: &HttpRequest) -> Result<HttpResponse, TransportError> {
            self.seen.lock().unwrap().push(req.url.clone());
            Ok(HttpResponse {
                status: 200,
                headers: Vec::new(),
                body: Box::new(std::io::Cursor::new(self.manifest.clone().into_bytes())),
            })
        }
    }

    let feed = |version: &str| {
        let url = format!(
            "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v{version}-desktop/"
        );
        let names = [
            "mac-arm64.zip",
            "mac-x64.zip",
            "win-x64-setup.exe",
            "linux-x86_64.AppImage",
            "linux-arm64.AppImage",
        ];
        let sha = rune_base64::STANDARD.encode([7u8; 64]);
        let files: String = names
            .iter()
            .map(|n| {
                format!(
                    "  - url: {url}Open-Artifacts-{version}-{n}\n    sha512: {sha}\n    size: 10\n"
                )
            })
            .collect();
        Feed {
            manifest: format!("version: {version}\nfiles:\n{files}"),
            seen: Mutex::new(Vec::new()),
        }
    };
    let controller = || {
        DesktopUpdateController::new(
            "1.0.0",
            "https://downloads.open-artifacts.com/desktop",
            current_target_platform(),
            false,
        )
    };

    let sha = rune_base64::STANDARD.encode([7u8; 64]);
    for (url, size) in [("https://evil.example/Open-Artifacts.zip", 10), ("", 0)] {
        let names = [
            "mac-arm64.zip",
            "mac-x64.zip",
            "win-x64-setup.exe",
            "linux-x86_64.AppImage",
            "linux-arm64.AppImage",
        ];
        let files: String = names
            .iter()
            .map(|n| {
                let good = format!("https://github.com/open-artifacts-ai/open-artifacts/releases/download/v1.2.0-desktop/Open-Artifacts-1.2.0-{n}");
                let url = if url.is_empty() { good } else { format!("{url}-{n}") };
                format!("  - url: {url}\n    sha512: {sha}\n    size: {size}\n")
            })
            .collect();
        let bad = Feed {
            manifest: format!("version: 1.2.0\nfiles:\n{files}"),
            seen: Mutex::new(Vec::new()),
        };
        assert!(controller().check_only(&bad).is_err(), "{url} {size}");
    }
    assert!(
        controller()
            .with_max_payload_bytes(5)
            .check_only(&feed("1.2.0"))
            .is_err()
    );

    let newer = feed("1.2.0");
    assert_eq!(
        controller().check_only(&newer),
        Ok(Some("1.2.0".to_owned()))
    );
    assert_eq!(newer.seen.lock().unwrap().len(), 1, "manifest only");
    assert_eq!(controller().check_only(&feed("1.0.0")), Ok(None));
}

#[test]
fn advanced_tab_lists_the_shipped_rows() {
    let mut s = scene("tabs-advanced-light");
    assert_eq!(s.settings_section, SettingsSection::Advanced);
    let host = s.active_instance().unwrap().host();
    s.offline = false;
    let shown = texts(&runtime(s, SIZES[0]));
    for copy in [
        "Local connections and troubleshooting.".to_owned(),
        "Desktop helper".to_owned(),
        format!("Delivers live messages and comments for agents on {host}."),
        "Review status".to_owned(),
        "Workspace".to_owned(),
        "Switch workspace".to_owned(),
        "Sign out".to_owned(),
        "Diagnostics".to_owned(),
        "Show logs".to_owned(),
        "Manual setup".to_owned(),
        "Copy link".to_owned(),
        "Copy MCP config".to_owned(),
        "CLI tools".to_owned(),
        "Install CLI tools".to_owned(),
    ] {
        assert!(shown.contains(&copy), "{copy}");
    }
}

#[test]
fn review_status_opens_the_helper_status() {
    let mut rt = runtime(scene("tabs-advanced-light"), SIZES[0]);
    rt.click("settings-review-helper");
    assert!(rt.state.helper_open);
}

#[test]
fn workspace_addresses_resolve_like_the_shipped_field() {
    use crate::workspace_address::{Address, resolve, saved_input};
    assert_eq!(resolve("  "), Address::Empty);
    assert_eq!(
        resolve("acme"),
        Address::Valid("https://acme.open-artifacts.app".into())
    );
    assert_eq!(
        resolve("https://Artifacts.Example.com/a/x"),
        Address::Valid("https://artifacts.example.com".into())
    );
    for (raw, error) in [
        (
            "http://acme.example.com",
            "Workspace address must use HTTPS.",
        ),
        (
            "ac me",
            "Enter a workspace slug (like acme) or a valid HTTPS domain.",
        ),
        (
            "-acme",
            "Slugs can use lowercase letters, numbers, and hyphens.",
        ),
        (
            "open-artifacts.app",
            "Include your workspace name before .open-artifacts.app (for example: acme).",
        ),
    ] {
        assert_eq!(resolve(raw), Address::Invalid(error), "{raw}");
    }
    assert_eq!(saved_input("https://hq.open-artifacts.app"), "hq");
    assert_eq!(
        saved_input("https://artifacts.example.com"),
        "artifacts.example.com"
    );
}

#[test]
fn workspace_addresses_honor_staging_hosted_domain_strictly() {
    use crate::workspace_address::{
        Address, PROD_HOSTED_DOMAIN, STAGING_HOSTED_DOMAIN, hosted_domain_for_env,
        resolve_with_domain, saved_input_with_domain,
    };

    for non_staging in [
        None,
        Some(""),
        Some("production"),
        Some("STAGING"),
        Some("staging.evil"),
        Some("https://evil.example"),
    ] {
        assert_eq!(
            hosted_domain_for_env(non_staging),
            PROD_HOSTED_DOMAIN,
            "{non_staging:?}"
        );
    }
    assert_eq!(
        hosted_domain_for_env(Some("staging")),
        STAGING_HOSTED_DOMAIN
    );
    assert_eq!(
        hosted_domain_for_env(Some("  staging  ")),
        STAGING_HOSTED_DOMAIN
    );

    assert_eq!(
        resolve_with_domain("m2-walk", PROD_HOSTED_DOMAIN),
        Address::Valid("https://m2-walk.open-artifacts.app".into())
    );
    assert_eq!(
        resolve_with_domain("m2-walk", STAGING_HOSTED_DOMAIN),
        Address::Valid("https://m2-walk.open-artifacts-staging.app".into())
    );
    assert_eq!(
        resolve_with_domain("m2-walk", "evil.example"),
        Address::Valid("https://m2-walk.open-artifacts.app".into())
    );
    assert_eq!(
        resolve_with_domain("m2-walk.open-artifacts-staging.app", STAGING_HOSTED_DOMAIN),
        Address::Valid("https://m2-walk.open-artifacts-staging.app".into())
    );
    assert_eq!(
        resolve_with_domain("m2-walk.open-artifacts.app", STAGING_HOSTED_DOMAIN),
        Address::Valid("https://m2-walk.open-artifacts.app".into())
    );
    assert_eq!(
        resolve_with_domain("artifacts.example.com", STAGING_HOSTED_DOMAIN),
        Address::Valid("https://artifacts.example.com".into())
    );
    assert_eq!(
        resolve_with_domain("open-artifacts-staging.app", STAGING_HOSTED_DOMAIN),
        Address::Invalid(
            "Include your workspace name before .open-artifacts-staging.app (for example: acme)."
        )
    );
    assert_eq!(
        resolve_with_domain("open-artifacts.app", STAGING_HOSTED_DOMAIN),
        Address::Invalid(
            "Include your workspace name before .open-artifacts.app (for example: acme)."
        )
    );

    assert_eq!(
        saved_input_with_domain(
            "https://m2-walk.open-artifacts-staging.app",
            STAGING_HOSTED_DOMAIN
        ),
        "m2-walk"
    );
    assert_eq!(
        saved_input_with_domain("https://m2-walk.open-artifacts.app", STAGING_HOSTED_DOMAIN),
        "m2-walk.open-artifacts.app"
    );
    assert_eq!(
        saved_input_with_domain(
            "https://m2-walk.open-artifacts-staging.app",
            PROD_HOSTED_DOMAIN
        ),
        "m2-walk.open-artifacts-staging.app"
    );
    assert_eq!(
        saved_input_with_domain("https://open-artifacts-staging.app", STAGING_HOSTED_DOMAIN),
        ""
    );

    let mut state = scene("signin");
    state.hosted_base_domain = STAGING_HOSTED_DOMAIN;
    state.signin_input.replace_text("m2-walk");
    assert!(state.submit_signin_workspace());
    assert_eq!(
        state.signin_waiting_origin.as_deref(),
        Some("https://m2-walk.open-artifacts-staging.app")
    );
}

fn switching() -> Runtime<AppState> {
    let mut rt = runtime(scene("tabs-advanced-light"), SIZES[0]);
    rt.click("settings-switch-workspace");
    assert_eq!(rt.state.screen, DesktopScreen::SignIn);
    rt.frame(2.0);
    rt
}

fn assert_switch_ended(s: &AppState) {
    assert!(!s.switching_workspace);
    assert!(s.pending_auth.is_none() && s.signin_waiting_origin.is_none());
}

#[test]
fn switch_workspace_shows_the_shipped_card() {
    let rt = switching();
    let host = rt.state.active_instance().unwrap().host();
    let shown = texts(&rt);
    for copy in [
        "Open Artifacts · Switch Workspace".to_owned(),
        format!("← Back to {host}"),
        "Switch workspace".to_owned(),
        format!("You stay signed into {host} until the new sign-in finishes."),
        "Workspace address".to_owned(),
        "Local synced folders on disk are never deleted when switching workspaces.".to_owned(),
        "Cancel (stay on hq)".to_owned(),
        "Continue in browser".to_owned(),
    ] {
        assert!(shown.contains(&copy), "{copy}\n{shown}");
    }
    assert!(!shown.contains("Sign in to your workspace"));
    assert!(rt.find("signin-back-workspace").is_none());
}

#[test]
fn every_way_out_of_the_switch_card_ends_the_pending_sign_in() {
    for key in ["switch-back", "switch-cancel"] {
        let mut rt = switching();
        rt.update(|s: &mut AppState, _| s.signin_input.replace_text("acme"));
        rt.frame(3.0);
        rt.click("switch-continue");
        assert!(rt.state.pending_auth.is_some(), "waiting");
        rt.frame(4.0);
        rt.click(key);
        assert_eq!(rt.state.screen, DesktopScreen::Settings, "{key}");
        assert_switch_ended(&rt.state);
    }
    let mut rt = switching();
    rt.update(|s: &mut AppState, tx| {
        let ev = rune::KeyEvent {
            key: rune::Key::Escape,
            mods: rune::Mods::default(),
        };
        assert!(crate::desktop::on_key(s, &ev, tx));
    });
    assert_eq!(rt.state.screen, DesktopScreen::Settings);
    assert_switch_ended(&rt.state);
}

#[test]
fn continue_waits_for_a_new_valid_address() {
    for (address, enabled) in [("", false), ("ac me", false), ("hq", false), ("acme", true)] {
        let mut rt = switching();
        rt.update(|s: &mut AppState, _| s.signin_input.replace_text(address));
        rt.frame(3.0);
        if rt
            .elements()
            .iter()
            .any(|e| e.key.as_deref() == Some("switch-continue") && e.focusable)
        {
            rt.click("switch-continue");
        }
        assert_eq!(rt.state.pending_auth.is_some(), enabled, "{address:?}");
    }
}

#[test]
fn switch_card_matches_the_shipped_edge_and_type() {
    for dark in [false, true] {
        let theme = if dark { "dark" } else { "light" };
        let rt = runtime(scene(&format!("switch-error-{theme}")), SIZES[0]);
        let t = crate::theme::StudioTheme::resolve(dark);
        let ring = rect(&rt, "switch-card-ring");
        let card = rect(&rt, "switch-card");
        assert!(
            close(card[2], 440.0) && ring[2] - card[2] == 2.0,
            "{ring:?} {card:?}"
        );
        let element = |key: &str| {
            rt.elements()
                .into_iter()
                .find(|e| e.key.as_deref() == Some(key))
                .unwrap()
        };
        assert_eq!(
            element("switch-card-ring").border_color,
            Some(t.border_strong)
        );
        assert_eq!(element("switch-titlebar").fill, t.chrome);
        for e in rt.elements() {
            let size = match e.text.as_deref() {
                Some("Cancel (stay on hq)" | "Continue in browser") => (12.0, None),
                Some(s) if s.starts_with("← Back to") => (12.0, None),
                Some(s) if s.starts_with("Local synced") => (12.0, Some(17.4)),
                Some(s) if s.starts_with("Sign-in timed out") => (12.0, Some(17.4)),
                Some("Open Artifacts · Switch Workspace") => (12.5, None),
                _ => continue,
            };
            let style = e.text_style.unwrap();
            assert_eq!(style.size, size.0, "{:?}", e.text);
            if let Some(lh) = size.1 {
                assert!((style.line_height - lh).abs() < 0.01, "{:?}", e.text);
            }
        }
    }
}

#[test]
fn switch_card_shots_fit_at_both_widths() {
    for size in SIZES {
        for name in ["switch", "switch-waiting", "switch-error"] {
            for theme in ["light", "dark"] {
                let rt = runtime(scene(&format!("{name}-{theme}")), size);
                let found: Vec<String> = rt
                    .overflow_warnings()
                    .into_iter()
                    .map(|w| w.message)
                    .collect();
                assert!(found.is_empty(), "{name} {size:?}: {found:#?}");
                let card = rect(&rt, "switch-card");
                assert!(card[2] <= 440.0 && card[0] >= 0.0 && card[0] + card[2] <= size.0);
                let shown = texts(&rt);
                assert_eq!(
                    shown.contains("Waiting for sign-in in your browser..."),
                    name == "switch-waiting"
                );
                assert_eq!(shown.contains("timed out"), name == "switch-error");
            }
        }
    }
}

#[test]
fn sign_out_keeps_the_pending_changes_guard() {
    let mut s = scene("tabs-advanced-light");
    let id = s.registry.active_instance_id.clone().unwrap();
    s.folders.clear();
    let tabs = s.tab_managers.get_mut(&id).unwrap();
    let tab = tabs.active_tab().id.clone();
    tabs.mark_tab_dirty(&tab, true);
    assert!(s.pending_changes_for_instance(&id) > 0);
    let mut rt = runtime(s, SIZES[0]);
    rt.click("settings-sign-out");
    assert_eq!(
        rt.state.instance_dialog,
        Some(InstanceDialogMode::SignOut {
            instance_id: id.clone()
        })
    );
    rt.frame(2.0);
    assert!(rt.find("dialog-confirm-signout").is_none(), "blocked");
    assert!(rt.find("dialog-blocked-reconnect").is_some());
}

#[test]
fn copy_link_and_mcp_config_hold_the_origin_and_no_secret() {
    let s = scene("tabs-advanced-light");
    let id = s.registry.active_instance_id.clone().unwrap();
    let secret = crate::credentials::SessionSecret::new("oa_secret_session_token").unwrap();
    s.credentials.write_session_token(&id, &secret).unwrap();
    let at = origin(&s);
    let mut rt = runtime(s, SIZES[0]);

    rt.click("settings-copy-link");
    assert_eq!(copied(&mut rt), format!("{at}/mcp"));
    assert_eq!(mcp_url(&at), format!("{at}/mcp"));

    rt.click("settings-copy-mcp");
    let text = copied(&mut rt);
    let config: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(
        config,
        json!({"mcpServers": {"open-artifacts": {"url": format!("{at}/mcp")}}})
    );
    assert_eq!(text, mcp_config_json(&at));
    for secret in ["oa_secret", "token", "Bearer", "headers", "env"] {
        assert!(!text.contains(secret), "{secret}");
    }
    assert_eq!(
        rt.state.settings_note.as_deref(),
        Some("MCP config copied.")
    );
}

#[test]
fn show_logs_opens_a_private_log_folder_and_nothing_else() {
    let tmp = TempDir::new();
    let mut s = scene("tabs-advanced-light");
    s.bus_home = Some(tmp.0.clone());
    let mut rt = runtime(s, SIZES[0]);
    rt.click("settings-show-logs");
    let requests = rt.take_path_requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, tmp.0.join("logs"));
    assert!(tmp.0.join("logs").is_dir());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(tmp.0.join("logs"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o700);
    }
}

#[cfg(unix)]
#[test]
fn show_logs_refuses_a_linked_log_folder() {
    let tmp = TempDir::new();
    let elsewhere = TempDir::new();
    std::os::unix::fs::symlink(&elsewhere.0, tmp.0.join("logs")).unwrap();
    let mut s = scene("tabs-advanced-light");
    s.bus_home = Some(tmp.0.clone());
    let mut rt = runtime(s, SIZES[0]);
    rt.click("settings-show-logs");
    assert!(rt.take_path_requests().is_empty());
    assert_eq!(
        rt.state.settings_note.as_deref(),
        Some("Could not complete the action. Try again.")
    );
}

#[cfg(unix)]
#[test]
fn show_logs_refuses_a_linked_bus_home() {
    let tmp = TempDir::new();
    let elsewhere = TempDir::new();
    let link = tmp.0.join("home");
    std::os::unix::fs::symlink(&elsewhere.0, &link).unwrap();
    let mut s = scene("tabs-advanced-light");
    s.bus_home = Some(link);
    let mut rt = runtime(s, SIZES[0]);
    rt.click("settings-show-logs");
    assert!(rt.take_path_requests().is_empty());
    assert!(!elsewhere.0.join("logs").exists());
}

#[test]
fn windows_launchers_refuse_characters_cmd_would_expand() {
    use crate::advanced_actions::cmd_safe;
    assert!(cmd_safe(r"C:\Users\me\app.exe"));
    for bad in ["a\"b", "a%b", "a\rb", "a\nb", "a\0b", "a!b"] {
        assert!(!cmd_safe(bad), "{bad:?}");
    }
}

#[cfg(unix)]
#[test]
fn cli_readiness_is_cached_until_refreshed() {
    let tmp = TempDir::new();
    let mut s = scene("tabs-advanced-light");
    s.bus_home = Some(tmp.0.clone());
    s.cli_bin_dir = Some(tmp.0.join("bin"));
    s.cli_app_exe = Some(tmp.0.join("app"));
    s.refresh_cli_ready();
    assert!(!s.cli_ready);
    let _ = helper(&tmp);
    use std::os::unix::fs::PermissionsExt;
    for dir in ["runtime", "runtime/desktop"] {
        fs::set_permissions(tmp.0.join(dir), fs::Permissions::from_mode(0o700)).unwrap();
    }
    let mut rt = runtime(s, SIZES[0]);
    assert!(texts(&rt).contains("Available in the installed desktop app"));
    rt.click("nav-settings-advanced");
    rt.frame(2.0);
    assert!(rt.state.cli_ready);
    assert!(texts(&rt).contains("Install oa and oa-bus in"));
}

#[cfg(unix)]
fn helper(tmp: &TempDir) -> BusSpawnSpec {
    use std::os::unix::fs::PermissionsExt;
    let dir = tmp.0.join("runtime/desktop");
    fs::create_dir_all(&dir).unwrap();
    for name in ["node", "oa-bus.mjs"] {
        let path = dir.join(name);
        fs::write(&path, "x").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    }
    build_bus_spawn_spec(
        &dir.join("node"),
        &dir,
        "oa-bus.mjs",
        &tmp.0,
        &[],
        &Default::default(),
        true,
    )
    .unwrap()
}

#[cfg(unix)]
#[test]
fn install_cli_tools_creates_launchers_and_never_replaces_a_command() {
    let tmp = TempDir::new();
    let spec = helper(&tmp);
    let app = tmp.0.join("app");
    fs::write(&app, "x").unwrap();
    let bin = tmp.0.join("bin");

    install_cli_tools(&bin, &app, &spec).unwrap();
    assert_eq!(fs::read_link(bin.join("oa")).unwrap(), app);
    let shim = fs::read_to_string(bin.join("oa-bus")).unwrap();
    assert!(shim.starts_with("#!/bin/sh\nexec '"), "{shim}");
    assert!(shim.trim_end().ends_with("oa-bus.mjs' \"$@\""), "{shim}");
    install_cli_tools(&bin, &app, &spec).expect("running it again changes nothing");

    fs::write(bin.join("oa-bus"), "mine").unwrap();
    fs::remove_file(bin.join("oa")).unwrap();
    assert!(install_cli_tools(&bin, &app, &spec).is_err());
    assert_eq!(fs::read_to_string(bin.join("oa-bus")).unwrap(), "mine");
    assert!(!bin.join("oa").exists(), "nothing is half installed");
}

#[test]
fn install_cli_tools_is_disabled_without_the_desktop_helper() {
    let tmp = TempDir::new();
    let mut s = scene("tabs-advanced-light");
    s.bus_home = Some(tmp.0.clone());
    s.cli_bin_dir = Some(tmp.0.join("bin"));
    let mut rt = runtime(s, SIZES[0]);
    assert!(texts(&rt).contains("Available in the installed desktop app"));
    let button = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("settings-install-cli"))
        .unwrap();
    assert!(!button.focusable);
    rt.update(|s: &mut AppState, _| s.install_cli());
    assert!(!tmp.0.join("bin").exists());
}

#[test]
fn only_the_name_is_bold_on_the_current_instance() {
    let rt = runtime(scene("tabs-instances-light"), SIZES[0]);
    let title = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("instance-title-current"))
        .unwrap();
    assert_eq!(title.text.as_deref(), Some("HQ · Current"));
    let weight = title.text_style.map(|t| t.weight).unwrap();
    assert!(close(weight, 400.0), "base weight {weight}");
}

#[test]
fn instances_subtitle_sits_4px_below_the_heading() {
    let rt = runtime(scene("tabs-instances-light"), SIZES[0]);
    let [_, y, _, h] = rect(&rt, "settings-instances-title");
    let sub = rect(&rt, "settings-instances-sub");
    assert!(close(sub[1] - (y + h), 4.0), "{}", sub[1] - (y + h));
}

#[test]
fn heading_row_starts_at_the_pane_padding() {
    for (size, pad) in [(SIZES[0], 24.0), (SIZES[1], 16.0)] {
        let rt = runtime(scene("tabs-advanced-light"), size);
        let top = rect(&rt, "settings-head")[1] - rect(&rt, "settings-root")[1];
        assert!(close(top, pad), "{size:?}: {top}");
    }
}

#[test]
fn heading_row_pads_10px_sticks_and_tab_bars_are_10px_apart() {
    for size in SIZES {
        let rt = runtime(scene("tabs-advanced-light"), size);
        let head = rect(&rt, "settings-head");
        assert!(close(head[3], 48.0), "10 + 28 + 10, got {}", head[3]);
        let groups = rect(&rt, "settings-groups");
        let nav = rect(&rt, "settings-nav");
        let gap = nav[1] - (groups[1] + groups[3]) - 0.0;
        assert!(close(gap, 10.0), "{size:?}: tab bar gap {gap}");
    }
    // A short window, so the body has something to scroll.
    for size in [(1280.0, 420.0), (390.0, 560.0)] {
        let mut rt = runtime(scene("tabs-advanced-light"), size);
        let nav = rect(&rt, "settings-nav")[1];
        rt.update(|_: &mut AppState, tx| tx.scroll_to("settings-root", 0.0, 200.0));
        rt.frame(10.0);
        rt.frame(20.0);
        assert!(
            rect(&rt, "settings-nav")[1] < nav,
            "{size:?}: did not scroll"
        );
        let pane = rect(&rt, "settings-root");
        let stuck = rect(&rt, "settings-head");
        assert!(close(stuck[1], pane[1]), "{size:?}: {stuck:?} {pane:?}");
    }
    let rt = runtime(scene("tabs-advanced-light"), SIZES[0]);
    let back = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("settings-back-workspace"))
        .unwrap();
    let strong = crate::theme::StudioTheme::resolve(false).border_strong;
    assert_eq!(back.border_color, Some(strong));
}

#[test]
fn rows_take_the_shipped_heights_at_1280() {
    let rt = runtime(scene("tabs-instances-light"), SIZES[0]);
    let id = rt.state.registry.active_instance_id.clone().unwrap();
    let h = rect(&rt, &format!("settings-inst-row-{id}"))[3];
    assert!(close(h, 81.0), "instance row {h}");

    let rt = runtime(scene("tabs-startup-tray-light"), SIZES[0]);
    for key in ["settings-row-login", "settings-row-tray"] {
        let h = rect(&rt, key)[3];
        assert!((63.0..=65.5).contains(&h), "{key} {h}");
    }
}

#[test]
fn appearance_picker_is_three_equal_columns() {
    let rt = runtime(scene("tabs-startup-tray-light"), SIZES[0]);
    let picker = rect(&rt, "appearance-segmented-picker");
    assert!(close(picker[2], 276.0), "{}", picker[2]);
    for size in SIZES {
        let rt = runtime(scene("tabs-startup-tray-light"), size);
        let widths: Vec<f32> = ["theme-system", "theme-light", "theme-dark"]
            .iter()
            .map(|k| rect(&rt, k)[2])
            .collect();
        assert!(
            widths.iter().all(|w| close(*w, widths[0])),
            "{size:?}: {widths:?}"
        );
    }
    let rt = runtime(scene("tabs-startup-tray-light"), SIZES[1]);
    assert!(rect(&rt, "appearance-segmented-picker")[2] > 300.0);
}

#[test]
fn empty_instances_says_how_to_start() {
    for size in SIZES {
        let rt = runtime(scene("tabs-instances-empty-light"), size);
        assert!(rt.state.registry.instances.is_empty());
        let shown = texts(&rt);
        assert!(shown.contains("No instances connected"));
        assert!(shown.contains("Add an Open Artifacts address to get started."));
        assert!(rt.overflow_warnings().is_empty());
    }
}
