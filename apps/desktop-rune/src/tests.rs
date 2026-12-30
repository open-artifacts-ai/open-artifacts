//! Comprehensive unit, security-invariant, live Unix-socket bus bridge, and headless
//! Rune `Runtime` visual/interaction/occlusion tests for Open Artifacts Desktop (Rune).

use std::collections::BTreeMap;
use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;

use rune::{CloseResponse, Env, Key, KeyEvent, Mods, QuitReason, QuitResponse, Runtime, Tx};

use crate::bus_bridge::{
    BusRuntimeState, BusSupervisorMachine, build_bus_spawn_spec, sanitize_bus_env,
    verify_contained_path,
};
use crate::desktop::{on_close_request, on_key, on_quit_request};
use crate::instances::{
    FileInstanceRegistryStore, InstanceConnectionStatus, InstanceTabState, RegistryError,
};
use crate::origins::{
    DesktopZone, NavigationDecision, NavigationInput, NormalizeOriginOptions,
    PARTITION_LOCAL_PAGES, ValidateCanonicalOriginOptions, WindowOpenDisposition, WindowOpenInput,
    assert_oauth_callback_origin_match, content_origins_from_csp, decide_navigation,
    decide_window_open, is_server_partition, normalize_instance_origin, origin_token_key,
    partition_for_instance_origin, validate_canonical_instance_origin,
};
use crate::state::{
    AppState, DeepLinkTarget, DesktopScreen, InstanceDialogMode, QuitPromptKind,
    SECONDARY_WINDOW_KEY, SettingsSection, parse_open_artifacts_deep_link,
};
use crate::tabs::{InstanceTabManager, QuitGuardDecision};
use crate::ui::view;
use crate::webview::{
    ContentPermission, EmbeddedWebViewSlot, NativeHostHandleKind, PartitionStorageSpec,
    WorkspaceBridgeRequest, WorkspaceHistoryDirection, WorkspaceHistorySource,
    WorkspaceThemePreference, authorize_workspace_bridge_sender, guard_content_permission,
    handle_workspace_bridge_message,
};

fn env_light() -> Env {
    Env::new(false, 2.0)
}

fn env_dark() -> Env {
    Env::new(true, 2.0)
}

// ---------------------------------------------------------------------------
// 1. Security Origin, Partition, CSP & Navigation Guards (`origins.ts` parity)
// ---------------------------------------------------------------------------

#[test]
fn partition_hash_matches_desktop_core_sha256_prefix() {
    let p = partition_for_instance_origin(
        "https://hq.open-artifacts.app",
        NormalizeOriginOptions::default(),
    )
    .unwrap();
    assert_eq!(p, "persist:oa-3e47ff843efe7e85b88d9d8d");
    assert!(is_server_partition(Some(&p)));
    assert_eq!(p.len(), "persist:oa-".len() + 24);
    let p2 = partition_for_instance_origin(
        "https://artifacts.leourbina.com",
        NormalizeOriginOptions::default(),
    )
    .unwrap();
    assert_ne!(
        p, p2,
        "distinct origins must never share a storage partition"
    );
}

#[test]
fn canonical_origin_rejects_paths_creds_http_and_numeric_ipv4_aliases() {
    let opts = ValidateCanonicalOriginOptions {
        allow_dev_http: false,
        allow_bare_host: true,
    };
    assert_eq!(
        validate_canonical_instance_origin("hq.open-artifacts.app", opts).unwrap(),
        "https://hq.open-artifacts.app"
    );
    assert!(
        validate_canonical_instance_origin("https://hq.open-artifacts.app/path", opts).is_err()
    );
    assert!(
        validate_canonical_instance_origin("https://user:pass@hq.open-artifacts.app", opts)
            .is_err()
    );
    assert!(validate_canonical_instance_origin("http://hq.open-artifacts.app", opts).is_err());
    assert!(validate_canonical_instance_origin("https://2130706433", opts).is_err());
    assert!(validate_canonical_instance_origin("intranet", opts).is_err());
    assert!(validate_canonical_instance_origin("http://localhost:8787", opts).is_err());
    assert_eq!(
        validate_canonical_instance_origin("localhost", opts).unwrap(),
        "https://localhost"
    );

    let dev_opts = ValidateCanonicalOriginOptions {
        allow_dev_http: true,
        allow_bare_host: false,
    };
    assert_eq!(
        validate_canonical_instance_origin("http://127.0.0.1:8787", dev_opts).unwrap(),
        "http://127.0.0.1:8787"
    );
}

#[test]
fn csp_parser_extracts_single_concrete_sandbox_origin_and_fails_closed() {
    let opts = NormalizeOriginOptions::default();
    assert_eq!(
        content_origins_from_csp(
            "default-src 'self'; frame-src https://hq.open-artifacts.page https://challenges.cloudflare.com; connect-src 'self' https://hq.open-artifacts.page",
            opts
        ),
        vec!["https://hq.open-artifacts.page".to_owned()]
    );
    // Rejects wildcard, multiple policies, backslashes, paths, or ambiguous frame-src ∩ connect-src.
    assert!(content_origins_from_csp("frame-src https://*.open-artifacts.page", opts).is_empty());
    assert!(
        content_origins_from_csp(
            "frame-src https://hq.open-artifacts.page\\evil; connect-src https://hq.open-artifacts.page\\evil",
            opts
        )
        .is_empty()
    );
    assert!(
        content_origins_from_csp(
            "frame-src https://hq.open-artifacts.page:8443/path; connect-src https://hq.open-artifacts.page:8443/path",
            opts
        )
        .is_empty()
    );
    assert_eq!(
        content_origins_from_csp(
            "frame-src https://hq.open-artifacts.page:8443; connect-src https://hq.open-artifacts.page:8443",
            opts
        ),
        vec!["https://hq.open-artifacts.page:8443".to_owned()]
    );
    assert!(
        content_origins_from_csp("frame-src https://a.page, frame-src https://b.page", opts)
            .is_empty()
    );
    assert!(
        content_origins_from_csp(
            "frame-src https://a.page https://b.page; connect-src https://a.page https://b.page",
            opts
        )
        .is_empty()
    );
}

#[test]
fn navigation_and_window_open_enforce_strict_sandbox_isolation() {
    let allowed = vec!["https://hq.open-artifacts.app".to_owned()];
    let content = vec!["https://hq.open-artifacts.page".to_owned()];

    // Main frame on instance origin: allow.
    assert!(matches!(
        decide_navigation(&NavigationInput {
            source_zone: DesktopZone::Server,
            target_url: "https://hq.open-artifacts.app/a/abc123",
            allowed_instance_origins: &allowed,
            allowed_content_origins: &content,
            allow_dev_http: false,
            local_preview_origin: None,
            is_main_frame: true,
            is_redirect: false,
        }),
        NavigationDecision::Allow { .. }
    ));

    // Subframe on concrete *.open-artifacts.page content origin: allow.
    assert!(matches!(
        decide_navigation(&NavigationInput {
            source_zone: DesktopZone::Server,
            target_url: "https://hq.open-artifacts.page/a/abc123",
            allowed_instance_origins: &allowed,
            allowed_content_origins: &content,
            allow_dev_http: false,
            local_preview_origin: None,
            is_main_frame: false,
            is_redirect: false,
        }),
        NavigationDecision::Allow { .. }
    ));

    // Main frame trying to load *.open-artifacts.page or off-origin: external, never in-webview allow.
    assert!(matches!(
        decide_navigation(&NavigationInput {
            source_zone: DesktopZone::Server,
            target_url: "https://evil.example.com/phish",
            allowed_instance_origins: &allowed,
            allowed_content_origins: &content,
            allow_dev_http: false,
            local_preview_origin: None,
            is_main_frame: true,
            is_redirect: false,
        }),
        NavigationDecision::OpenExternal { .. }
    ));

    // Redirect off allowed origin or file:// or javascript:: ALWAYS BLOCK.
    for (url, redirect, main_frame) in [
        ("https://evil.example.com", true, true),
        ("file:///etc/passwd", false, true),
        ("javascript:alert(1)", false, false),
        ("https://evil.example.com", false, false),
    ] {
        assert!(
            matches!(
                decide_navigation(&NavigationInput {
                    source_zone: DesktopZone::Server,
                    target_url: url,
                    allowed_instance_origins: &allowed,
                    allowed_content_origins: &content,
                    allow_dev_http: false,
                    local_preview_origin: None,
                    is_main_frame: main_frame,
                    is_redirect: redirect,
                }),
                NavigationDecision::Block { .. }
            ),
            "expected block for url={url} redirect={redirect} main={main_frame}"
        );
    }

    // Window open fails closed on default/save/other dispositions, opens external on explicit tab/window HTTPS.
    for blocked_disp in [
        WindowOpenDisposition::Default,
        WindowOpenDisposition::SaveToDisk,
        WindowOpenDisposition::Other,
    ] {
        assert!(matches!(
            decide_window_open(&WindowOpenInput {
                target_url: "https://docs.open-artifacts.com",
                allow_dev_http: false,
                disposition: Some(blocked_disp),
            }),
            NavigationDecision::Block { .. }
        ));
    }
    for open_disp in [
        WindowOpenDisposition::ForegroundTab,
        WindowOpenDisposition::BackgroundTab,
        WindowOpenDisposition::NewWindow,
    ] {
        assert!(matches!(
            decide_window_open(&WindowOpenInput {
                target_url: "https://docs.open-artifacts.com",
                allow_dev_http: false,
                disposition: Some(open_disp),
            }),
            NavigationDecision::OpenExternal { .. }
        ));
    }

    // Chrome zone only allows app://desktop; LocalPage zone only allows pinned loopback preview origin.
    assert_eq!(PARTITION_LOCAL_PAGES, "persist:oa-local-pages");
    assert!(matches!(
        decide_navigation(&NavigationInput {
            source_zone: DesktopZone::Chrome,
            target_url: "app://desktop/index.html",
            allowed_instance_origins: &allowed,
            allowed_content_origins: &[],
            allow_dev_http: false,
            local_preview_origin: None,
            is_main_frame: true,
            is_redirect: false,
        }),
        NavigationDecision::Allow { .. }
    ));
    assert!(matches!(
        decide_navigation(&NavigationInput {
            source_zone: DesktopZone::LocalPage,
            target_url: "http://127.0.0.1:4321/preview.html",
            allowed_instance_origins: &allowed,
            allowed_content_origins: &[],
            allow_dev_http: false,
            local_preview_origin: Some("http://127.0.0.1:4321"),
            is_main_frame: true,
            is_redirect: false,
        }),
        NavigationDecision::Allow { .. }
    ));
}

#[test]
fn oauth_origin_pinning_and_keychain_key_validation() {
    assert!(
        assert_oauth_callback_origin_match(
            "https://hq.open-artifacts.app",
            "https://hq.open-artifacts.app/auth/callback",
            NormalizeOriginOptions::default(),
        )
        .is_ok()
    );
    assert!(
        assert_oauth_callback_origin_match(
            "https://hq.open-artifacts.app",
            "https://artifacts.leourbina.com",
            NormalizeOriginOptions::default(),
        )
        .is_err()
    );
    assert_eq!(
        origin_token_key("inst_abc123").unwrap(),
        "instance_inst_abc123_session_token"
    );
    assert!(origin_token_key("../escape").is_err());
    assert!(
        normalize_instance_origin("ftp://example.com", NormalizeOriginOptions::default()).is_err()
    );
}

// ---------------------------------------------------------------------------
// 2. Multi-Instance Registry & Isolation Invariants (`#4283` / `#5855`)
// ---------------------------------------------------------------------------

#[test]
fn multi_instance_registry_isolates_grants_blocks_pending_and_persists_v2_json() {
    let dir = std::env::temp_dir().join(format!("oa-rune-inst-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let reg_path = dir.join("instances.json");
    let legacy_path = dir.join("instance-origin.json");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        &legacy_path,
        r#"{"instanceOrigin":"https://hq.open-artifacts.app"}"#,
    )
    .unwrap();

    // One-time migration from Electron legacy single-instance file.
    let store = FileInstanceRegistryStore::new(reg_path.clone(), Some(legacy_path), false);
    let mut reg = store.load();
    assert_eq!(reg.version, 2);
    assert_eq!(reg.instances.len(), 1);
    let hq_id = reg.instances[0].instance_id.clone();
    reg.set_connector_grants("claude-code", std::slice::from_ref(&hq_id))
        .unwrap();

    // Adding a second instance must NEVER inherit existing connector grants.
    let personal = reg
        .add_instance(
            "artifacts.leourbina.com",
            Some("Personal"),
            InstanceConnectionStatus::Connected,
            false,
            1000,
            NormalizeOriginOptions::default(),
        )
        .unwrap();
    assert!(reg.has_connector_grant("claude-code", &hq_id));
    assert!(!reg.has_connector_grant("claude-code", &personal.instance_id));
    assert_eq!(
        reg.get_by_origin(
            "https://hq.open-artifacts.app",
            NormalizeOriginOptions::default()
        )
        .map(|r| r.instance_id.as_str()),
        Some(hq_id.as_str())
    );
    assert!(reg.duplicate_labels().is_empty());

    // Duplicate origin rejected.
    assert!(matches!(
        reg.add_instance(
            "https://artifacts.leourbina.com",
            None,
            InstanceConnectionStatus::Connected,
            false,
            1001,
            NormalizeOriginOptions::default(),
        ),
        Err(RegistryError::DuplicateOrigin { .. })
    ));

    // Switching active instance NEVER mutates connector grants.
    reg.switch_active(&personal.instance_id).unwrap();
    assert!(reg.has_connector_grant("claude-code", &hq_id));
    assert!(!reg.has_connector_grant("claude-code", &personal.instance_id));
    assert_eq!(
        reg.get_by_origin(
            "https://hq.open-artifacts.app",
            NormalizeOriginOptions::default()
        )
        .map(|r| r.instance_id.as_str()),
        Some(hq_id.as_str())
    );
    assert!(reg.duplicate_labels().is_empty());

    // Saved tabs strip /auth paths and sensitive query tokens.
    reg.save_tabs(
        &hq_id,
        &InstanceTabState {
            urls: vec![
                "https://hq.open-artifacts.app/a/good".into(),
                "https://hq.open-artifacts.app/auth/callback?token=secret".into(),
                "https://hq.open-artifacts.app/a/leak?access_token=abc".into(),
                "https://artifacts.leourbina.com/a/cross-origin".into(),
            ],
            active_index: 0,
        },
        1002,
        NormalizeOriginOptions::default(),
    )
    .unwrap();
    assert_eq!(
        reg.get_by_id(&hq_id)
            .unwrap()
            .saved_tabs
            .as_ref()
            .unwrap()
            .urls,
        vec!["https://hq.open-artifacts.app/a/good".to_owned()]
    );

    // Pending changes block both sign-out and removal.
    assert!(matches!(
        reg.sign_out_instance(&personal.instance_id, 2, 1003),
        Err(RegistryError::PendingChanges {
            pending_count: 2,
            ..
        })
    ));
    assert!(matches!(
        reg.remove_instance(&personal.instance_id, 1),
        Err(RegistryError::PendingChanges {
            pending_count: 1,
            ..
        })
    ));

    // Persist and reload byte-compatibly.
    store.save(&reg).unwrap();
    let reloaded = store.load();
    assert_eq!(reloaded, reg);

    // Removing with 0 pending cleans up cleanly without touching sibling instance.
    let mut reg2 = reloaded;
    reg2.remove_instance(&personal.instance_id, 0).unwrap();
    assert_eq!(reg2.instances.len(), 1);
    assert_eq!(reg2.active_instance_id.as_deref(), Some(hq_id.as_str()));

    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 3. WebView Bridge Authorization, Permissions & Partition Storage
// ---------------------------------------------------------------------------

#[test]
fn webview_bridge_and_permissions_block_sandboxed_artifact_subframes() {
    let ws_origin = "https://hq.open-artifacts.app";

    // Top-level workspace frame may invoke allowlisted actions.
    let parsed = handle_workspace_bridge_message(
        r#"{"action":"tab","url":"/a/doc123","title":"Spec"}"#,
        "https://hq.open-artifacts.app/library",
        true,
        ws_origin,
    )
    .unwrap();
    assert_eq!(
        parsed,
        WorkspaceBridgeRequest::Tab {
            url: "/a/doc123".into(),
            title: Some("Spec".into()),
        }
    );

    // Untrusted *.open-artifacts.page subframe is STRICTLY rejected.
    assert!(
        authorize_workspace_bridge_sender(
            "https://hq.open-artifacts.page/a/doc123",
            false,
            ws_origin
        )
        .is_err()
    );
    assert!(
        handle_workspace_bridge_message(
            r#"{"action":"settings"}"#,
            "https://hq.open-artifacts.page/a/doc123",
            false,
            ws_origin,
        )
        .is_err()
    );

    // Cross-origin tab request over bridge is rejected.
    assert!(
        handle_workspace_bridge_message(
            r#"{"action":"tab","url":"https://evil.example.com/x"}"#,
            "https://hq.open-artifacts.app/",
            true,
            ws_origin,
        )
        .is_err()
    );

    // Strict schema validation: unknown fields (on both unit and struct variants), invalid enums,
    // oversized bounds, and bad presenter URLs rejected.
    assert!(
        handle_workspace_bridge_message(
            r#"{"action":"settings","extra":true}"#,
            "https://hq.open-artifacts.app/",
            true,
            ws_origin,
        )
        .is_err()
    );
    assert!(
        handle_workspace_bridge_message(
            r#"{"action":"tab","url":"/a/1","extra":1}"#,
            "https://hq.open-artifacts.app/",
            true,
            ws_origin,
        )
        .is_err()
    );
    assert_eq!(
        handle_workspace_bridge_message(
            r#"{"action":"theme","preference":"dark"}"#,
            "https://hq.open-artifacts.app/",
            true,
            ws_origin,
        )
        .unwrap(),
        WorkspaceBridgeRequest::Theme {
            preference: WorkspaceThemePreference::Dark,
        }
    );
    assert!(
        handle_workspace_bridge_message(
            r#"{"action":"theme","preference":"neon"}"#,
            "https://hq.open-artifacts.app/",
            true,
            ws_origin,
        )
        .is_err()
    );
    assert_eq!(
        handle_workspace_bridge_message(
            r#"{"action":"history","direction":"back","source":"iframe-wheel"}"#,
            "https://hq.open-artifacts.app/",
            true,
            ws_origin,
        )
        .unwrap(),
        WorkspaceBridgeRequest::History {
            direction: WorkspaceHistoryDirection::Back,
            source: Some(WorkspaceHistorySource::IframeWheel),
        }
    );
    assert!(
        handle_workspace_bridge_message(
            r#"{"action":"history","direction":"sideways"}"#,
            "https://hq.open-artifacts.app/",
            true,
            ws_origin,
        )
        .is_err()
    );
    assert!(
        handle_workspace_bridge_message(
            r#"{"action":"folders","folderId":""}"#,
            "https://hq.open-artifacts.app/",
            true,
            ws_origin,
        )
        .is_err()
    );
    assert!(
        handle_workspace_bridge_message(
            &format!(
                r#"{{"action":"tab","url":"/a/1","title":"{}"}}"#,
                "x".repeat(257)
            ),
            "https://hq.open-artifacts.app/",
            true,
            ws_origin,
        )
        .is_err()
    );
    assert!(
        handle_workspace_bridge_message(
            r#"{"action":"presenter","url":"javascript:alert(1)"}"#,
            "https://hq.open-artifacts.app/",
            true,
            ws_origin,
        )
        .is_err()
    );
    assert!(
        handle_workspace_bridge_message(
            r#"{"action":"presenter","url":"https://user:pass@hq.open-artifacts.app/p"}"#,
            "https://hq.open-artifacts.app/",
            true,
            ws_origin,
        )
        .is_err()
    );
    assert!(
        handle_workspace_bridge_message(
            r#"{"action":"presenter","url":"https://hq.open-artifacts.app/a/1/present"}"#,
            "https://hq.open-artifacts.app/",
            true,
            ws_origin,
        )
        .is_ok()
    );

    // Permissions: only main-frame workspace fullscreen + sanitized clipboard write allowed.
    assert!(guard_content_permission(
        ContentPermission::Fullscreen,
        true,
        "https://hq.open-artifacts.app/a/1",
        ws_origin,
    ));
    assert!(!guard_content_permission(
        ContentPermission::Fullscreen,
        false,
        "https://hq.open-artifacts.page/a/1",
        ws_origin,
    ));
    assert!(guard_content_permission(
        ContentPermission::ClipboardSanitizedWrite,
        true,
        "https://hq.open-artifacts.app/a/1",
        ws_origin,
    ));
    for denied in [
        ContentPermission::Camera,
        ContentPermission::Microphone,
        ContentPermission::Geolocation,
        ContentPermission::Notifications,
        ContentPermission::Midi,
        ContentPermission::Other,
    ] {
        assert!(!guard_content_permission(
            denied,
            true,
            "https://hq.open-artifacts.app/a/1",
            ws_origin,
        ));
    }

    // EmbeddedWebViewSlot starts fail-closed (no synthesized *.open-artifacts.page origin before CSP),
    // fails closed on invalid bind_tab, and populates sandbox origin strictly via apply_shell_csp.
    let mut slot = EmbeddedWebViewSlot::new(ws_origin, false);
    assert!(slot.bridge_attached);
    assert!(!slot.suppressed_by_overlay);
    assert!(slot.allowed_content_origins.is_empty());
    assert!(slot.sandbox_iframe_origin.is_none());
    #[cfg(target_os = "windows")]
    {
        assert_eq!(slot.inspect_handle_kind(), NativeHostHandleKind::Win32);
        assert!(slot.has_display_handle());
    }
    #[cfg(not(target_os = "windows"))]
    {
        assert_eq!(
            slot.inspect_handle_kind(),
            NativeHostHandleKind::UnavailableHeadless
        );
        assert!(!slot.has_display_handle());
    }
    let before_partition = slot.active_partition.clone();
    let before_url = slot.active_url.clone();
    assert!(!slot.bind_tab(
        "http://evil.example.com",
        "http://evil.example.com/x",
        false
    ));
    assert_eq!(slot.active_partition, before_partition);
    assert_eq!(slot.active_url, before_url);
    assert!(slot.bind_tab(ws_origin, "https://hq.open-artifacts.app/a/1", false));
    assert!(slot.allowed_content_origins.is_empty());
    slot.apply_shell_csp(
        "frame-src https://hq.open-artifacts.page; connect-src 'self' https://hq.open-artifacts.page",
        false,
    );
    assert_eq!(
        slot.sandbox_iframe_origin.as_deref(),
        Some("https://hq.open-artifacts.page")
    );
    assert!(matches!(
        slot.check_navigation(
            ws_origin,
            "https://hq.open-artifacts.page/a/1",
            false,
            false,
            false
        ),
        NavigationDecision::Allow { .. }
    ));
    let before_blocked = slot.blocked_navigation_count;
    assert!(matches!(
        slot.check_navigation(ws_origin, "https://evil.example.com", false, false, false),
        NavigationDecision::Block { .. }
    ));
    assert_eq!(slot.blocked_navigation_count, before_blocked + 1);

    // Storage partition specs yield distinct directories and RFC-4122 UUIDs.
    let spec_a = PartitionStorageSpec::for_instance(
        Path::new("/tmp/oa-test"),
        "https://hq.open-artifacts.app",
        false,
    )
    .unwrap();
    let spec_b = PartitionStorageSpec::for_instance(
        Path::new("/tmp/oa-test"),
        "https://artifacts.leourbina.com",
        false,
    )
    .unwrap();
    assert_ne!(spec_a.data_dir, spec_b.data_dir);
    assert_ne!(spec_a.uuid_hyphenated(), spec_b.uuid_hyphenated());
}

// ---------------------------------------------------------------------------
// 4. Tab Manager, Rate Limiting, & Quit Guard
// ---------------------------------------------------------------------------

#[test]
fn tab_manager_enforces_pinned_home_overflow_rate_limit_and_quit_guard() {
    let mut tm = InstanceTabManager::new("https://hq.open-artifacts.app", false, None).unwrap();
    assert!(
        !tm.close_tab("tab_home"),
        "pinned home tab must never close"
    );

    // Cross-origin tab opens fail closed.
    assert!(tm.open_tab("https://evil.example.com/a/1", None).is_err());

    // Open 7 artifact tabs -> 5 visible + 2 overflow.
    for i in 1..=7 {
        tm.open_tab(
            &format!("https://hq.open-artifacts.app/a/doc{i}"),
            Some(&format!("Doc {i}")),
        )
        .unwrap();
    }
    let snap = tm.snapshot();
    assert_eq!(snap.visible_tabs.len(), 5);
    assert_eq!(snap.overflow_tabs.len(), 2);

    // Rate-limit external browser opens (5 per 10 seconds).
    for i in 0..5 {
        assert!(matches!(
            tm.evaluate_tab_navigation("tab_home", "https://example.org", true, false, 1000 + i),
            NavigationDecision::OpenExternal { .. }
        ));
    }
    assert!(matches!(
        tm.evaluate_tab_navigation("tab_home", "https://example.org", true, false, 1006),
        NavigationDecision::Block { reason } if reason == "external_open_rate_limited"
    ));

    assert!(matches!(
        tm.evaluate_tab_window_open(
            "https://docs.open-artifacts.com",
            Some(WindowOpenDisposition::NewWindow),
            20_000
        ),
        NavigationDecision::OpenExternal { .. }
    ));
    assert!(
        tm.open_local_preview("http://127.0.0.1:4321/index.html", Some("Blocked"))
            .is_err()
    );
    let mut tm_preview = InstanceTabManager::new(
        "https://hq.open-artifacts.app",
        false,
        Some("http://127.0.0.1:4321".to_owned()),
    )
    .unwrap();
    let local_tab = tm_preview
        .open_local_preview("http://127.0.0.1:4321/index.html", Some("Local Preview"))
        .unwrap();
    assert_eq!(local_tab.partition, PARTITION_LOCAL_PAGES);
    let (saved, _idx) = tm.saved_urls();
    assert_eq!(saved.len(), 8);

    // Quit guard catches dirty tab.
    tm.mark_tab_dirty("tab_1", true);
    assert!(matches!(
        tm.request_quit(None),
        QuitGuardDecision::Prompt(dirty) if dirty.len() == 1 && dirty[0].id == "tab_1"
    ));
}

// ---------------------------------------------------------------------------
// 5. Bundled `oa-bus` Runtime Containment, Env Sanitization & Live Socket Probe
// ---------------------------------------------------------------------------

#[test]
fn bus_spawn_containment_env_sanitization_and_backoff_supervisor() {
    let dir = std::env::temp_dir().join(format!("oa-rune-bus-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let runtime_dir = dir.join("runtime");
    std::fs::create_dir_all(&runtime_dir).unwrap();
    let entry = runtime_dir.join("oa-bus.mjs");
    std::fs::write(&entry, "// stub\n").unwrap();

    // Valid contained path succeeds.
    let resolved = verify_contained_path(&dir, "runtime/oa-bus.mjs", true).unwrap();
    assert!(resolved.ends_with(Path::new("runtime").join("oa-bus.mjs")));

    // Traversal, absolute paths, and symlink escapes outside base_dir rejected.
    assert!(verify_contained_path(&dir, "../etc/passwd", false).is_err());
    assert!(verify_contained_path(&dir, "/etc/passwd", false).is_err());
    #[cfg(unix)]
    {
        let escape_target =
            std::env::temp_dir().join(format!("oa-escape-{}.txt", std::process::id()));
        std::fs::write(&escape_target, "outside").unwrap();
        let link_path = runtime_dir.join("escape-link.mjs");
        let _ = std::fs::remove_file(&link_path);
        std::os::unix::fs::symlink(&escape_target, &link_path).unwrap();
        assert!(verify_contained_path(&dir, "runtime/escape-link.mjs", true).is_err());
        let _ = std::fs::remove_file(&escape_target);
    }

    // Environment sanitizer strips NODE_OPTIONS / LD_PRELOAD / unrelated secrets.
    let mut parent_env = BTreeMap::new();
    parent_env.insert("PATH".into(), "/usr/bin:/bin".into());
    parent_env.insert("NODE_OPTIONS".into(), "--inspect=0.0.0.0".into());
    parent_env.insert("LD_PRELOAD".into(), "/tmp/evil.so".into());
    parent_env.insert("AWS_SECRET_ACCESS_KEY".into(), "topsecret".into());

    let host_bus_home = dir.join("oa-bus-home");
    let clean = sanitize_bus_env(&parent_env, &host_bus_home).unwrap();
    assert_eq!(
        clean.get("OA_BUS_HOME").map(String::as_str),
        Some(host_bus_home.to_string_lossy().as_ref())
    );
    assert_eq!(clean.get("PATH").map(String::as_str), Some("/usr/bin:/bin"));
    assert!(!clean.contains_key("NODE_OPTIONS"));
    assert!(!clean.contains_key("LD_PRELOAD"));
    assert!(!clean.contains_key("AWS_SECRET_ACCESS_KEY"));

    let host_runtime = std::env::current_exe().unwrap();
    let spec = build_bus_spawn_spec(
        &host_runtime,
        &dir,
        "runtime/oa-bus.mjs",
        &host_bus_home,
        &["daemon".into()],
        &parent_env,
        true,
    )
    .unwrap();
    assert_eq!(spec.args.last().map(String::as_str), Some("daemon"));

    // Explicit Unix platform policy check runs identically on all hosts including Windows CI.
    let unix_clean = crate::bus_bridge::sanitize_bus_env_for_platform(
        &parent_env,
        Path::new("/tmp/oa-bus-home"),
        crate::bus_bridge::BusTargetPlatform::Unix,
    )
    .unwrap();
    assert_eq!(
        unix_clean.get("OA_BUS_HOME").map(String::as_str),
        Some("/tmp/oa-bus-home")
    );

    // Backoff state machine escalates exponentially and caps at max_restarts.
    let mut sup = BusSupervisorMachine::default();
    sup.on_started(4242, 1000);
    assert_eq!(sup.on_unexpected_exit(Some(1), 2000), Some(1_000));
    assert_eq!(sup.on_unexpected_exit(Some(1), 3000), Some(2_000));
    assert_eq!(sup.on_unexpected_exit(Some(1), 4000), Some(4_000));
    assert_eq!(sup.on_unexpected_exit(Some(1), 5000), Some(8_000));
    assert_eq!(sup.on_unexpected_exit(Some(1), 6000), Some(16_000));
    assert_eq!(sup.on_unexpected_exit(Some(1), 7000), None);
    assert_eq!(sup.state, BusRuntimeState::Error);
    sup.on_stop();
    assert_eq!(sup.state, BusRuntimeState::Stopped);

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn bus_unix_socket_probe_speaks_bus_ipc_status_protocol() {
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixListener;
    use std::time::Duration;

    use crate::bus_bridge::parse_bus_status_reply;

    let sock_path = std::env::temp_dir().join(format!("oa-rune-bus-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&sock_path);
    let listener = UnixListener::bind(&sock_path).unwrap();

    let server = std::thread::spawn(move || {
        let (mut conn, _) = listener.accept().unwrap();
        let mut line = String::new();
        let mut reader = BufReader::new(conn.try_clone().unwrap());
        reader.read_line(&mut line).unwrap();
        assert!(line.contains(r#""type":"status""#));
        let reply = r#"{"v":1,"id":"status","type":"status","pid":9001,"hub":"connected","label":"dev-box","machine_id":"m123","namespaces":[{"namespace":"hq","agents":[{"name":"rune-lead","kind":"antigravity","state":"live"}]}],"instances":[{"name":"hq","link":"connected","revoked":false}]}"#;
        conn.write_all(format!("{reply}\n").as_bytes()).unwrap();
    });

    let status = crate::bus_bridge::probe_local_bus_daemon(&sock_path, Duration::from_secs(2));
    server.join().unwrap();
    let _ = std::fs::remove_file(&sock_path);

    assert!(status.reachable);
    assert_eq!(status.pid, Some(9001));
    assert_eq!(status.hub_state, "connected");
    assert_eq!(status.live_agent_count, 1);
    assert_eq!(status.live_agents[0].name, "rune-lead");
    assert_eq!(status.instance_lanes.len(), 1);

    // Malformed / error / unsupported protocol version frames fail closed.
    let err_status = parse_bus_status_reply(
        r#"{"v":1,"id":"status","type":"error","message":"unauthorized"}"#,
        &PathBuf::from("/tmp/bus.sock"),
    );
    assert!(!err_status.reachable);
    assert!(
        err_status
            .error
            .as_deref()
            .unwrap()
            .contains("unauthorized")
    );
    let wrong_v = parse_bus_status_reply(
        r#"{"v":2,"id":"status","type":"status","pid":1,"hub":"connected"}"#,
        &PathBuf::from("/tmp/bus.sock"),
    );
    assert!(!wrong_v.reachable);
    assert!(wrong_v.error.as_deref().unwrap().contains("version"));

    // Unterminated socket reply fails closed instead of reading unbounded memory.
    let big_sock =
        std::env::temp_dir().join(format!("oa-rune-bus-big-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&big_sock);
    let big_listener = UnixListener::bind(&big_sock).unwrap();
    let big_server = std::thread::spawn(move || {
        let (mut conn, _) = big_listener.accept().unwrap();
        let mut req_line = String::new();
        let mut r = BufReader::new(conn.try_clone().unwrap());
        let _ = r.read_line(&mut req_line);
        let _ = conn.write_all(b"{\"v\":1,\"type\":\"status\"}");
    });
    let big_status = crate::bus_bridge::probe_local_bus_daemon(&big_sock, Duration::from_secs(2));
    big_server.join().unwrap();
    let _ = std::fs::remove_file(&big_sock);
    assert!(!big_status.reachable);
    assert!(big_status.error.as_deref().unwrap().contains("newline"));
}

// ---------------------------------------------------------------------------
// 6. Headless Rune Runtime UI, NativeView Occlusion & Interaction Tests
// ---------------------------------------------------------------------------

#[test]
fn headless_runtime_mounts_native_view_and_hides_it_when_overlays_open() {
    let mut rt = Runtime::new(AppState::default_demo(), view, (1280.0, 800.0), env_light());
    rt.frame(0.0);

    // Workspace mounted: titlebar + instance switcher + 1 NativeView slot.
    assert!(rt.find("oa-titlebar").is_some());
    assert!(rt.find("oa-instance-switch").is_some());
    assert_eq!(
        rt.native_views().len(),
        1,
        "workspace must mount exactly one NativeView slot when unobstructed"
    );

    // Click `#oa-instance-switch`: popover opens AND NativeView is suppressed so OS webview
    // can never paint over the dropdown!
    let (x, y) = rt.find("oa-instance-switch").unwrap();
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(0.05);
    assert!(rt.state.instance_menu_open);
    assert!(rt.find("oa-instance-popover").is_some());
    assert_eq!(
        rt.native_views().len(),
        0,
        "NativeView must unmount/hide while instance switcher popover is open"
    );

    // Click second instance (`Personal`): switches active instance, closes popover, rebinds
    // partition, and remounts NativeView!
    let personal_id = rt.state.registry.instances[1].instance_id.clone();
    let pick_key = format!("inst-pick-{personal_id}");
    let (px, py) = rt.find(&pick_key).unwrap();
    rt.pointer_down(px, py);
    rt.pointer_up(px, py);
    rt.frame(0.10);
    assert!(!rt.state.instance_menu_open);
    assert_eq!(
        rt.state.registry.active_instance_id.as_deref(),
        Some(personal_id.as_str())
    );
    assert!(
        rt.state
            .webview
            .active_url
            .contains("artifacts.leourbina.com")
    );
    assert_eq!(rt.native_views().len(), 1);
}

#[test]
fn headless_runtime_quick_open_find_bar_and_quit_guard_interactions() {
    let mut rt = Runtime::new(AppState::default_demo(), view, (1280.0, 800.0), env_dark());
    rt.frame(0.0);

    // Cmd/Ctrl+K opens Quick Open and hides NativeView.
    rt.update(|s: &mut AppState, tx: &mut Tx| {
        assert!(on_key(
            s,
            &KeyEvent {
                key: Key::Command('k'),
                mods: Mods::default()
            },
            tx
        ));
    });
    rt.frame(0.05);
    assert!(rt.state.quick_open);
    assert!(rt.find("quick-open-modal").is_some());
    assert_eq!(rt.native_views().len(), 0);

    // Escape closes Quick Open.
    rt.update(|s: &mut AppState, tx: &mut Tx| {
        assert!(on_key(
            s,
            &KeyEvent {
                key: Key::Escape,
                mods: Mods::default()
            },
            tx
        ));
    });
    rt.frame(0.10);
    assert!(!rt.state.quick_open);
    assert_eq!(rt.native_views().len(), 1);

    // Cmd/Ctrl+F opens floating Find bar directly in Rune chrome.
    rt.update(|s: &mut AppState, tx: &mut Tx| {
        assert!(on_key(
            s,
            &KeyEvent {
                key: Key::Command('f'),
                mods: Mods::default()
            },
            tx
        ));
    });
    rt.frame(0.15);
    assert!(rt.state.find_open);
    assert!(rt.find("oa-find-bar").is_some());

    // Unsaved dirty tab defers close & quit with QuitGuard modal.
    let mut close_resp = CloseResponse::Close;
    let mut quit_resp = QuitResponse::Quit;
    rt.update(|s: &mut AppState, tx: &mut Tx| {
        close_resp = on_close_request(s, tx);
        quit_resp = on_quit_request(s, QuitReason::User, tx);
    });
    rt.frame(0.20);
    assert_eq!(close_resp, CloseResponse::Defer);
    assert_eq!(quit_resp, QuitResponse::Defer);
    assert!(matches!(
        rt.state.quit_prompt,
        Some((QuitPromptKind::QuitApp, _))
    ));
    assert!(rt.find("quit-guard-modal").is_some());
}

#[test]
fn headless_runtime_secondary_shared_window_stays_isolated_from_primary() {
    let ws = AppState::default_demo();
    let mut rt = Runtime::new(ws, view, (1040.0, 720.0), env_light());
    rt.set_window_key(Some(SECONDARY_WINDOW_KEY));
    rt.frame(0.0);

    // Secondary window omits primary instance switcher and binds its own pinned partition.
    assert!(rt.find("oa-instance-switch").is_none());
    assert!(rt.find("oa-titlebar").is_some());
    assert_eq!(rt.native_views().len(), 1);
}

#[test]
fn headless_runtime_settings_add_instance_and_deep_links() {
    let mut s = AppState::default_demo();
    s.screen = DesktopScreen::Settings;
    s.settings_section = SettingsSection::Instances;
    let mut rt = Runtime::new(s, view, (1280.0, 800.0), env_light());
    rt.frame(0.0);
    assert!(rt.find("settings-instances-section").is_some());

    // Open Add Instance dialog and submit valid host.
    let (ax, ay) = rt.find("settings-add-instance").unwrap();
    rt.pointer_down(ax, ay);
    rt.pointer_up(ax, ay);
    rt.frame(0.05);
    assert_eq!(rt.state.instance_dialog, Some(InstanceDialogMode::Add));

    rt.state
        .add_address_input
        .replace_text("team.open-artifacts.app");
    rt.state.add_label_input.replace_text("Team");
    assert!(rt.state.submit_add_instance());
    assert_eq!(rt.state.registry.instances.len(), 4);

    // Deep links parse cleanly and reject foreign schemes.
    assert_eq!(
        parse_open_artifacts_deep_link("open-artifacts://a/rune4997"),
        Some(DeepLinkTarget::Artifact {
            id: "rune4997".into()
        })
    );
    assert_eq!(
        parse_open_artifacts_deep_link("open-artifacts://auth/callback?state=xyz123"),
        Some(DeepLinkTarget::AuthCallback {
            raw_url: "open-artifacts://auth/callback?state=xyz123".into(),
            state: "xyz123".into()
        })
    );
    assert_eq!(
        parse_open_artifacts_deep_link("open-artifacts://focus"),
        Some(DeepLinkTarget::Focus)
    );
    assert_eq!(
        parse_open_artifacts_deep_link("OPEN-ARTIFACTS://FOCUS"),
        Some(DeepLinkTarget::Focus)
    );
    for malformed in [
        "open-artifacts://focus/",
        "open-artifacts://focus///",
        "open-artifacts://focus/extra/..",
        "open-artifacts://focus?token=leaked",
        "open-artifacts://focus/extra",
        "open-artifacts://focus#frag",
        "open-artifacts://focus:443",
        "open-artifacts://user@focus",
        " open-artifacts://focus ",
    ] {
        assert_eq!(
            parse_open_artifacts_deep_link(malformed),
            None,
            "expected malformed focus link to be rejected: {malformed}"
        );
    }
    assert_eq!(
        parse_open_artifacts_deep_link("https://evil.example.com/a/1"),
        None
    );
    assert!(rt.state.handle_deep_link("open-artifacts://a/rune4997"));
    let screen_before = rt.state.screen;
    assert!(crate::desktop::activate_deep_link(
        &mut rt.state,
        "open-artifacts://focus"
    ));
    assert_eq!(rt.state.screen, screen_before);
    assert!(!crate::desktop::activate_deep_link(
        &mut rt.state,
        "open-artifacts://focus/extra/.."
    ));
    assert!(!crate::desktop::activate_deep_link(
        &mut rt.state,
        "open-artifacts://auth/callback?code=unsolicited&state=xyz"
    ));
}

#[test]
fn all_named_visual_scenes_layout_without_panics_at_desktop_and_compact_widths() {
    let scenes = [
        "workspace-light",
        "workspace-dark",
        "switcher-light",
        "switcher-dark",
        "settings-instances",
        "settings-dark",
        "dialog-add",
        "dialog-remove-blocked",
        "quick-open",
        "find-bar",
        "tab-overflow",
        "quit-guard",
        "signin",
        "onboarding-handoff",
        "onboarding-step-2",
        "onboarding-step-3",
        "settings-appearance",
        "settings-appearance-dark",
        "settings-appearance-error",
        "tray",
        "tab-failed",
        "update-ready",
        "workspace-debug",
    ];
    for scene in scenes {
        for &(w, h) in &[(1280.0, 800.0), (390.0, 844.0)] {
            let mut state = AppState::default_demo();
            state.apply_scene(scene);
            let mut rt = Runtime::new(state, view, (w, h), env_light());
            rt.frame(0.0);
            let tree = rt.accessibility_json();
            assert!(
                !tree.to_string().is_empty(),
                "scene {scene} at {w}x{h} produced empty accessibility tree"
            );
        }
    }
}

// ---------------------------------------------------------------------------
// 7. Phase 2: OS Keychain (`rune::credentials`), S256 PKCE Loopback & Deep-Link Auth
// ---------------------------------------------------------------------------

#[test]
fn credentials_store_isolates_instances_redacts_debug_and_never_leaks_into_instances_json() {
    use crate::auth::{CookieSameSite, DesktopWebSessionCookie, TokenExchangeResult};
    use crate::credentials::{InstanceCredentialStore, SessionSecret, TokenStoreError};

    let store = InstanceCredentialStore::in_memory();
    assert!(!store.is_persistent());

    let secret_a = SessionSecret::new("tok_hq_secret_value_12345").unwrap();
    let secret_b = SessionSecret::new("tok_personal_secret_67890").unwrap();
    assert!(!format!("{secret_a:?}").contains("tok_hq_secret_value_12345"));

    // Invalid secrets and instance IDs fail closed.
    assert!(SessionSecret::new("   ").is_err());
    assert!(SessionSecret::new("tok\nbad").is_err());
    assert!(SessionSecret::new("x".repeat(2049)).is_err());
    assert!(matches!(
        store.write_session_token("../escape", &secret_a),
        Err(TokenStoreError::InvalidInstanceId(_))
    ));

    // Per-instance isolation across write / read / delete.
    store.write_session_token("inst_hq", &secret_a).unwrap();
    store
        .write_session_token("inst_personal", &secret_b)
        .unwrap();
    assert_eq!(
        store.read_session_token("inst_hq").unwrap(),
        Some(secret_a.clone())
    );
    assert_eq!(
        store.read_session_token("inst_personal").unwrap(),
        Some(secret_b.clone())
    );
    assert!(store.delete_session_token("inst_hq").unwrap());
    assert_eq!(store.read_session_token("inst_hq").unwrap(), None);
    assert_eq!(
        store.read_session_token("inst_personal").unwrap(),
        Some(secret_b)
    );

    // End-to-end AppState integration: token stays strictly in keychain, never in instances.json.
    let dir = std::env::temp_dir().join(format!("oa-rune-cred-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let reg_path = dir.join("instances.json");
    let mut state = AppState::default_demo();
    state.registry_store = Some(FileInstanceRegistryStore::new(
        reg_path.clone(),
        None,
        false,
    ));

    let bearer = "oa_live_bearer_token_never_on_disk_999";
    let inst_id = state
        .finish_signin_exchange(TokenExchangeResult {
            instance_origin: "https://team.open-artifacts.app".into(),
            session_token: SessionSecret::new(bearer).unwrap(),
            token_id: Some("123456789ABCDEFG".into()),
            web_session_cookie: Some(DesktopWebSessionCookie {
                name: "__Host-oa_session".into(),
                value: "cookie_val_abc".into(),
                path: "/".into(),
                http_only: true,
                secure: true,
                same_site: CookieSameSite::Lax,
                max_age_seconds: Some(3600),
            }),
        })
        .unwrap();

    assert_eq!(
        state
            .credentials
            .read_session_token(&inst_id)
            .unwrap()
            .as_ref()
            .map(SessionSecret::expose),
        Some(bearer)
    );
    let disk_json = std::fs::read_to_string(&reg_path).unwrap();
    assert!(
        !disk_json.contains(bearer),
        "bearer session token must NEVER be persisted into instances.json"
    );
    assert!(!disk_json.contains("cookie_val_abc"));

    // Signing out clears ONLY that instance's keychain secret.
    let hq_id = state.registry.instances[0].instance_id.clone();
    state
        .credentials
        .write_session_token(&hq_id, &SessionSecret::new("hq_keep_me").unwrap())
        .unwrap();
    assert!(state.confirm_sign_out_instance(&inst_id));
    assert_eq!(
        state.credentials.read_session_token(&inst_id).unwrap(),
        None
    );
    assert_eq!(
        state
            .credentials
            .read_session_token(&hq_id)
            .unwrap()
            .as_ref()
            .map(SessionSecret::expose),
        Some("hq_keep_me")
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pkce_handoff_deep_link_binding_rejects_replay_expiry_and_origin_mismatch() {
    use crate::auth::{
        AuthError, ConsumedStateRegistry, DEFAULT_AUTH_TTL_MS, complete_auth_callback,
        compute_s256_challenge, create_auth_handoff_with_bytes,
    };

    let handoff = create_auth_handoff_with_bytes(
        "https://hq.open-artifacts.app",
        "open-artifacts://auth/callback",
        false,
        10_000,
        DEFAULT_AUTH_TTL_MS,
        [0x11; 32],
        [0x22; 24],
    )
    .unwrap();
    assert_eq!(
        handoff.code_challenge,
        compute_s256_challenge(&handoff.code_verifier)
    );
    assert!(handoff.authorize_url.contains("code_challenge_method=S256"));
    assert!(
        handoff
            .authorize_url
            .starts_with("https://hq.open-artifacts.app/auth/desktop/authorize?")
    );
    assert!(!format!("{handoff:?}").contains(&handoff.code_verifier));

    // AppState deep-link callback without any pending sign-in MUST fail closed (no screen flip).
    let mut state = AppState::default_demo();
    state.screen = DesktopScreen::SignIn;
    assert!(!state.handle_deep_link("open-artifacts://auth/callback?state=forged&code=abc"));
    assert_eq!(state.screen, DesktopScreen::SignIn);

    // Start a real pending sign-in on HQ.
    let pending = state
        .start_signin_handoff(
            "https://hq.open-artifacts.app",
            "open-artifacts://auth/callback",
            None,
            10_000,
        )
        .unwrap();

    // Wrong state is rejected AND keeps the pending sign-in intact.
    assert_eq!(
        state.complete_auth_deep_link(
            "open-artifacts://auth/callback?state=wrong_state&code=abc",
            10_500
        ),
        Err(AuthError::StateMismatch)
    );
    assert!(state.pending_auth.is_some());

    // Cross-origin callback is rejected via assert_oauth_callback_origin_match AND keeps pending intact.
    let cross_origin_cb = format!(
        "open-artifacts://auth/callback?state={}&code=good_code&origin=https://evil.example.com",
        pending.state
    );
    assert!(matches!(
        state.complete_auth_deep_link(&cross_origin_cb, 10_600),
        Err(AuthError::OriginMismatch { .. })
    ));
    assert!(state.pending_auth.is_some());

    // Matching state + matching origin + valid code succeeds once and consumes state.
    let valid_cb = format!(
        "open-artifacts://auth/callback?state={}&code=good_code_42&origin=https://hq.open-artifacts.app",
        pending.state
    );
    let verified = state.complete_auth_deep_link(&valid_cb, 10_700).unwrap();
    assert_eq!(verified.code, "good_code_42");
    assert_eq!(verified.instance_origin, "https://hq.open-artifacts.app");
    assert!(state.pending_auth.is_none());

    // Replay of the exact same state fails closed even if re-tested directly.
    let mut consumed = ConsumedStateRegistry::new();
    let cb = format!(
        "open-artifacts://auth/callback?state={}&code=once_code",
        handoff.state
    );
    assert!(complete_auth_callback(&handoff, &cb, None, 10_500, false, &mut consumed).is_ok());
    assert_eq!(
        complete_auth_callback(&handoff, &cb, None, 10_600, false, &mut consumed),
        Err(AuthError::Replayed)
    );

    // Expired handoff fails closed.
    let mut consumed2 = ConsumedStateRegistry::new();
    assert_eq!(
        complete_auth_callback(
            &handoff,
            &cb,
            None,
            handoff.expires_at + 1,
            false,
            &mut consumed2
        ),
        Err(AuthError::Expired)
    );

    // Zero protocol jargon ("S256" / "PKCE") in user-facing UI messages.
    for err in [
        AuthError::NoPendingSignIn,
        AuthError::InvalidCallback,
        AuthError::Expired,
        AuthError::Replayed,
        AuthError::StateMismatch,
        AuthError::OriginMismatch {
            expected: "https://a.example".into(),
            actual: "https://b.example".into(),
        },
        AuthError::Denied("access_denied".into()),
        AuthError::InvalidCode,
        AuthError::Cancelled,
        AuthError::Timeout,
        AuthError::ExchangeFailed("err".into()),
    ] {
        let msg = err.user_message();
        assert!(!msg.contains("PKCE"), "jargon leaked in: {msg}");
        assert!(!msg.contains("S256"), "jargon leaked in: {msg}");
        assert!(!msg.contains('—'), "em dash leaked in: {msg}");
    }
}

#[test]
fn live_loopback_oauth_server_handles_forged_requests_and_exchanges_token_with_cookie() {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use crate::auth::{
        AuthError, ConsumedStateRegistry, CookieSameSite, DEFAULT_AUTH_TTL_MS, LoopbackOAuthServer,
        exchange_desktop_auth_code, loopback_http_client, parse_desktop_web_session_cookie,
    };

    let send_raw = |addr: std::net::SocketAddr, req: &str| -> String {
        let mut s = TcpStream::connect(addr).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        s.write_all(req.as_bytes()).unwrap();
        let mut resp = String::new();
        let _ = s.read_to_string(&mut resp);
        resp
    };

    let consumed = Arc::new(Mutex::new(ConsumedStateRegistry::new()));
    let server = LoopbackOAuthServer::start(
        "https://hq.open-artifacts.app",
        false,
        DEFAULT_AUTH_TTL_MS,
        Arc::clone(&consumed),
    )
    .unwrap();
    let addr = server.local_addr();
    assert!(addr.port() >= 1024);
    let expected_state = server.state().to_owned();

    // Non-GET -> 405; wrong path -> 404; forged state -> 400; cross-origin -> 400.
    let resp_post = send_raw(
        addr,
        "POST /auth/callback HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
    );
    assert!(resp_post.starts_with("HTTP/1.1 405"));
    let resp_404 = send_raw(addr, "GET /wrong HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    assert!(resp_404.starts_with("HTTP/1.1 404"));
    let resp_forged = send_raw(
        addr,
        "GET /auth/callback?state=forged&code=bad HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
    );
    assert!(resp_forged.starts_with("HTTP/1.1 400"));
    assert!(resp_forged.contains("Cache-Control: no-store"));
    assert!(!resp_forged.contains("script-src"));
    assert!(!resp_forged.contains("<script>"));
    assert!(resp_forged.contains("href=\"open-artifacts://focus\">Open Open Artifacts</a>"));
    let resp_wrong_origin = send_raw(
        addr,
        &format!(
            "GET /auth/callback?state={expected_state}&code=ok_code&origin=https://evil.example HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
        ),
    );
    assert!(resp_wrong_origin.starts_with("HTTP/1.1 400"));

    // Listener stayed alive after forged attempts; real callback succeeds immediately!
    let resp_ok = send_raw(
        addr,
        &format!(
            "GET /auth/callback?state={expected_state}&code=real_code_777 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
        ),
    );
    assert!(resp_ok.starts_with("HTTP/1.1 200"));
    assert!(resp_ok.contains("Sign-in complete"));
    assert!(resp_ok.contains("Content-Security-Policy: default-src 'none'"));
    let script_start = resp_ok
        .find("<script>")
        .expect("completion response must contain inline redirect script")
        + "<script>".len();
    let script_end = resp_ok[script_start..]
        .find("</script>")
        .expect("completion response script must be closed")
        + script_start;
    let inline_script = &resp_ok[script_start..script_end];
    assert!(inline_script.contains("window.location.replace(\"open-artifacts://focus\")"));
    let computed_hash = rune_base64::STANDARD.encode(<sha2::Sha256 as sha2::Digest>::digest(
        inline_script.as_bytes(),
    ));
    assert!(resp_ok.contains(&format!("script-src 'sha256-{computed_hash}'")));
    assert!(!resp_ok.contains("script-src 'unsafe-inline'"));
    assert!(resp_ok.contains("href=\"open-artifacts://focus\">Open Open Artifacts</a>"));
    assert!(resp_ok.contains(
        "<noscript><meta http-equiv=\"refresh\" content=\"0;url=open-artifacts://focus\"></noscript>"
    ));

    let verified = server.wait_for_callback(Duration::from_secs(2)).unwrap();
    assert_eq!(verified.code, "real_code_777");
    assert_eq!(verified.instance_origin, "https://hq.open-artifacts.app");

    // Cancel path tears down cleanly with zero sleeps.
    let mut server2 = LoopbackOAuthServer::start(
        "https://hq.open-artifacts.app",
        false,
        DEFAULT_AUTH_TTL_MS,
        consumed,
    )
    .unwrap();
    server2.cancel();
    assert_eq!(
        server2.wait_for_callback(Duration::from_secs(1)),
        Err(AuthError::Cancelled)
    );

    // Live token exchange over loopback mock HTTP server: verifies 302 refusal + 200 cookie parsing.
    let mock_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_thread = std::thread::spawn(move || {
        // Request 1: redirect -> must be refused by client without following.
        if let Ok((mut conn, _)) = mock_listener.accept() {
            let mut buf = [0u8; 2048];
            let _ = conn.read(&mut buf);
            let _ = conn.write_all(
                b"HTTP/1.1 302 Found\r\nLocation: https://evil.example/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
        }
        // Request 2: valid 200 JSON + Set-Cookie (read full headers + Content-Length body).
        if let Ok((mut conn, _)) = mock_listener.accept() {
            use std::io::{BufRead, BufReader};
            let mut reader = BufReader::new(conn.try_clone().unwrap());
            let mut head = String::new();
            let mut content_len = 0usize;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    break;
                }
                if let Some((k, v)) = line.split_once(':')
                    && k.trim().eq_ignore_ascii_case("content-length")
                {
                    content_len = v.trim().parse::<usize>().unwrap_or(0);
                }
                head.push_str(&line);
                if line == "\r\n" || line == "\n" {
                    break;
                }
            }
            let mut req_body = vec![0u8; content_len];
            reader.read_exact(&mut req_body).unwrap();
            let body_text = String::from_utf8_lossy(&req_body);
            assert!(head.starts_with("POST /auth/desktop/token HTTP/1.1"));
            assert!(body_text.contains("grant_type=authorization_code"));
            assert!(body_text.contains("code=real_code_777"));
            let body = r#"{"session_token":"sess_live_abc123","token_id":"123456789ABCDEFG"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: oa_session=web_cookie_99; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = conn.write_all(resp.as_bytes());
        }
    });

    let mut dev_verified = verified;
    dev_verified.instance_origin = format!("http://127.0.0.1:{}", mock_addr.port());
    let client = loopback_http_client();
    assert!(matches!(
        exchange_desktop_auth_code(&client, &dev_verified, true),
        Err(AuthError::ExchangeFailed(_))
    ));
    let exchanged = exchange_desktop_auth_code(&client, &dev_verified, true).unwrap();
    mock_thread.join().unwrap();

    assert_eq!(exchanged.session_token.expose(), "sess_live_abc123");
    assert_eq!(exchanged.token_id.as_deref(), Some("123456789ABCDEFG"));
    let cookie = exchanged.web_session_cookie.unwrap();
    assert_eq!(cookie.name, "oa_session");
    assert_eq!(cookie.value, "web_cookie_99");
    assert_eq!(cookie.same_site, CookieSameSite::Lax);

    // Strict HTTPS __Host-oa_session cookie parsing rejects Domain=, missing Secure, or wrong path.
    assert!(
        parse_desktop_web_session_cookie(
            &["__Host-oa_session=v1; Path=/; HttpOnly; Domain=open-artifacts.app; Secure".into()],
            "https://hq.open-artifacts.app",
            false,
        )
        .is_none()
    );
    assert!(
        parse_desktop_web_session_cookie(
            &["__Host-oa_session=v1; Path=/; HttpOnly".into()],
            "https://hq.open-artifacts.app",
            false,
        )
        .is_none()
    );
    let parsed_https = parse_desktop_web_session_cookie(
        &["__Host-oa_session=v1; Path=/; HttpOnly; Secure; SameSite=Strict".into()],
        "https://hq.open-artifacts.app",
        false,
    )
    .unwrap();
    assert!(parsed_https.secure);
    assert_eq!(parsed_https.same_site, CookieSameSite::Strict);
}

// ---------------------------------------------------------------------------
// 8. Phase 2: Windows Bus Env, Named-Pipe HMAC Framing & Live Child Sidecar Supervisor
// ---------------------------------------------------------------------------

#[test]
fn bus_windows_env_named_pipe_hmac_and_live_child_supervision() {
    use std::io::Cursor;

    use crate::bus_bridge::{
        BusTargetPlatform, compute_pipe_status_proof, exchange_bus_status_over_stream,
        read_pipe_secret, sanitize_bus_env_for_platform, verify_contained_path_for_platform,
        verify_pipe_status_proof, windows_daemon_pipe_path,
    };

    // Windows env allowlist matches case-insensitively and strips debugger/injection secrets.
    let mut win_env = BTreeMap::new();
    win_env.insert("Path".into(), r"C:\Windows\System32".into());
    win_env.insert("USERPROFILE".into(), r"C:\Users\Leo".into());
    win_env.insert("AppData".into(), r"C:\Users\Leo\AppData\Roaming".into());
    win_env.insert("localappdata".into(), r"C:\Users\Leo\AppData\Local".into());
    win_env.insert("SYSTEMROOT".into(), r"C:\Windows".into());
    win_env.insert("ComSpec".into(), r"C:\Windows\System32\cmd.exe".into());
    win_env.insert("TEMP".into(), r"C:\Temp".into());
    win_env.insert("tmp".into(), r"C:\Temp".into());
    win_env.insert("PATHEXT".into(), ".COM;.EXE;.BAT".into());
    win_env.insert("windir".into(), r"C:\Windows".into());
    win_env.insert("NODE_OPTIONS".into(), "--inspect".into());
    win_env.insert("LD_PRELOAD".into(), "/tmp/bad.so".into());
    win_env.insert("GITHUB_TOKEN".into(), "ghp_secret".into());

    let clean_win = sanitize_bus_env_for_platform(
        &win_env,
        Path::new(r"C:\Users\Leo\.oa-bus"),
        BusTargetPlatform::Windows,
    )
    .unwrap();
    assert_eq!(
        clean_win.get("OA_BUS_HOME").map(String::as_str),
        Some(r"C:\Users\Leo\.oa-bus")
    );
    for expected_key in [
        "Path",
        "USERPROFILE",
        "AppData",
        "localappdata",
        "SYSTEMROOT",
        "ComSpec",
        "TEMP",
        "tmp",
        "PATHEXT",
        "windir",
    ] {
        assert!(
            clean_win.contains_key(expected_key),
            "missing Windows env key {expected_key}"
        );
    }
    assert!(!clean_win.contains_key("NODE_OPTIONS"));
    assert!(!clean_win.contains_key("LD_PRELOAD"));
    assert!(!clean_win.contains_key("GITHUB_TOKEN"));

    // Windows path containment rejects backslash traversal and absolute Windows drive roots.
    assert!(
        verify_contained_path_for_platform(
            Path::new(r"C:\Program Files\OA\resources"),
            r"..\evil.exe",
            false,
            BusTargetPlatform::Windows,
        )
        .is_err()
    );
    assert!(
        verify_contained_path_for_platform(
            Path::new(r"C:\Program Files\OA\resources"),
            r"D:\evil.exe",
            false,
            BusTargetPlatform::Windows,
        )
        .is_err()
    );
    assert!(
        verify_contained_path_for_platform(
            Path::new(r"C:\Program Files\OA\resources"),
            r"runtime\oa-bus.mjs",
            false,
            BusTargetPlatform::Windows,
        )
        .is_ok()
    );

    // Windows named-pipe derivation, pipe-secret reading, and HMAC-SHA256 status proof verification.
    let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let pipe_a = windows_daemon_pipe_path(r"C:\Users\Leo\.oa-bus\", secret);
    let pipe_b = windows_daemon_pipe_path("c:/users/leo/.oa-bus", secret);
    assert_eq!(pipe_a, pipe_b);
    assert!(pipe_a.starts_with(r"\\.\pipe\oa-bus-"));
    assert_eq!(pipe_a.len(), r"\\.\pipe\oa-bus-".len() + 24);

    let nonce = "abcdef0123456789abcdef0123456789";
    let proof = compute_pipe_status_proof(secret, nonce);
    assert!(verify_pipe_status_proof(secret, nonce, Some(&proof)));
    assert!(!verify_pipe_status_proof(
        secret,
        nonce,
        Some(&"0".repeat(64))
    ));
    assert!(!verify_pipe_status_proof(secret, nonce, None));

    // Shared stream framing verifies v==1 + HMAC proof and rejects tampered proof.
    struct MockDuplex {
        written: Vec<u8>,
        reply: Cursor<Vec<u8>>,
    }
    impl std::io::Read for MockDuplex {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.reply.read(buf)
        }
    }
    impl std::io::Write for MockDuplex {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.written.extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    let ok_line = format!(
        "{{\"v\":1,\"id\":\"status\",\"type\":\"status\",\"pid\":777,\"hub\":\"connected\",\"proof\":\"{proof}\"}}\n"
    );
    let mut duplex = MockDuplex {
        written: Vec::new(),
        reply: Cursor::new(ok_line.into_bytes()),
    };
    let st_ok =
        exchange_bus_status_over_stream(&mut duplex, Path::new(&pipe_a), Some(nonce), Some(secret));
    assert!(st_ok.reachable);
    assert_eq!(st_ok.pid, Some(777));
    assert!(String::from_utf8_lossy(&duplex.written).contains(nonce));

    let bad_proof_line = "{\"v\":1,\"id\":\"status\",\"type\":\"status\",\"pid\":777,\"hub\":\"connected\",\"proof\":\"0000000000000000000000000000000000000000000000000000000000000000\"}\n";
    let mut bad_duplex = MockDuplex {
        written: Vec::new(),
        reply: Cursor::new(bad_proof_line.as_bytes().to_vec()),
    };
    let st_bad = exchange_bus_status_over_stream(
        &mut bad_duplex,
        Path::new(&pipe_a),
        Some(nonce),
        Some(secret),
    );
    assert!(!st_bad.reachable);
    assert!(st_bad.error.as_deref().unwrap().contains("proof"));

    // pipe-secret rejects symlinks on Unix.
    let dir = std::env::temp_dir().join(format!("oa-rune-sidecar-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let bus_home = dir.join("bus-home");
    let resources_dir = dir.join("resources");
    std::fs::create_dir_all(&bus_home).unwrap();
    std::fs::create_dir_all(resources_dir.join("runtime")).unwrap();
    std::fs::write(bus_home.join("pipe-secret"), format!("{secret}\n")).unwrap();
    assert_eq!(
        read_pipe_secret(&bus_home).unwrap().as_deref(),
        Some(secret)
    );

    #[cfg(unix)]
    {
        use std::sync::mpsc;
        use std::time::Duration;

        use crate::bus_bridge::{
            LiveSidecarSupervisor, SidecarKind, SidecarLaunchConfig, SupervisorEvent,
        };

        // Live child-process supervision with a real contained script (zero sleeps!).
        let script = resources_dir.join("runtime").join("mock-sidecar.sh");
        std::fs::write(
            &script,
            "echo \"ready OA_BUS_HOME=$OA_BUS_HOME SECRET=${AWS_SECRET_ACCESS_KEY:-clean}\" >&2\nread _eof || true\n",
        )
        .unwrap();

        let mut env_with_secret = BTreeMap::new();
        env_with_secret.insert("PATH".into(), "/usr/bin:/bin".into());
        env_with_secret.insert("AWS_SECRET_ACCESS_KEY".into(), "leaked_secret".into());

        let mut cfg = SidecarLaunchConfig::new(
            SidecarKind::LocalSync,
            PathBuf::from("/bin/sh"),
            resources_dir.clone(),
            "runtime/mock-sidecar.sh",
            bus_home.clone(),
        );
        cfg.parent_env = env_with_secret;
        cfg.stop_kill_timeout_ms = 2_000;

        let (ev_tx, ev_rx) = mpsc::channel();
        let sup = LiveSidecarSupervisor::start(cfg, move |ev| {
            let _ = ev_tx.send(ev);
        })
        .unwrap();

        let mut saw_started = false;
        let mut saw_sanitized_stderr = false;
        while !(saw_started && saw_sanitized_stderr) {
            match ev_rx.recv_timeout(Duration::from_secs(3)).unwrap() {
                SupervisorEvent::Started { pid, .. } => {
                    assert!(pid > 0);
                    saw_started = true;
                }
                SupervisorEvent::StderrLine { line, .. } => {
                    assert!(line.contains("SECRET=clean"), "unexpected stderr: {line}");
                    assert!(!line.contains("leaked_secret"));
                    saw_sanitized_stderr = true;
                }
                other => panic!("unexpected supervisor event before stop: {other:?}"),
            }
        }
        let snap = sup.snapshot();
        assert_eq!(snap.state, BusRuntimeState::Running);
        assert!(snap.pid.is_some());

        sup.stop();
        assert_eq!(sup.snapshot().state, BusRuntimeState::Stopped);

        // Crash-loop backoff reaches max_restarts and enters Error state cleanly (zero sleeps!).
        let crash_script = resources_dir.join("runtime").join("crash-sidecar.sh");
        std::fs::write(&crash_script, "exit 7\n").unwrap();
        let mut crash_cfg = SidecarLaunchConfig::new(
            SidecarKind::OaBus,
            PathBuf::from("/bin/sh"),
            resources_dir.clone(),
            "runtime/crash-sidecar.sh",
            bus_home.clone(),
        );
        crash_cfg.max_restarts = 2;
        crash_cfg.base_backoff_ms = 1;
        crash_cfg.max_backoff_ms = 4;

        let (crash_tx, crash_rx) = mpsc::channel();
        let crash_sup = LiveSidecarSupervisor::start(crash_cfg, move |ev| {
            let _ = crash_tx.send(ev);
        })
        .unwrap();

        let mut starts = 0usize;
        let mut reached_limit = false;
        while !reached_limit {
            match crash_rx.recv_timeout(Duration::from_secs(3)).unwrap() {
                SupervisorEvent::Started { .. } => starts += 1,
                SupervisorEvent::Exited {
                    code,
                    restart_delay_ms: None,
                    ..
                } => {
                    assert_eq!(code, Some(7));
                    reached_limit = true;
                }
                _ => {}
            }
        }
        assert_eq!(starts, 3, "initial start + 2 retries before terminal error");
        assert_eq!(crash_sup.snapshot().state, BusRuntimeState::Error);
        crash_sup.stop();
    }

    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 9. Phase 2: Platform Native WebView Adapters & Coordinator (`webview_platform`)
// ---------------------------------------------------------------------------

#[test]
fn platform_webview_adapters_enforce_policy_handles_and_coordinator() {
    use crate::auth::{CookieSameSite, DesktopWebSessionCookie};
    use crate::webview::PlatformWebViewDriver;
    use crate::webview_platform::headless::HeadlessWebViewBackend;
    use crate::webview_platform::linux::{LinuxDisplayServer, LinuxWebKitAdapter};
    use crate::webview_platform::macos::MacosWkWebViewAdapter;
    use crate::webview_platform::windows::{
        DcompVisualBinding, WebView2HostMode, WindowsWebView2Adapter,
    };
    use crate::webview_platform::{
        NativeWebViewBackend, WebViewAttachConfig, WebViewHostCoordinator, WebViewPlatformError,
        workspace_bridge_bootstrap_js,
    };

    let storage = PartitionStorageSpec::for_instance(
        Path::new("/tmp/oa-webview-test"),
        "https://hq.open-artifacts.app",
        false,
    )
    .unwrap();
    let config = WebViewAttachConfig::validated(
        storage.clone(),
        "https://hq.open-artifacts.app/a/doc1",
        false,
    )
    .unwrap();

    // Cross-origin initial URL fails closed.
    assert!(matches!(
        WebViewAttachConfig::validated(storage.clone(), "https://evil.example.com/", false),
        Err(WebViewPlatformError::CrossOriginInitialUrl { .. })
    ));

    // Bootstrap JS strictly checks `window!==window.top` so subframes never see the bridge,
    // and validates `channel_name` strictly to `[A-Za-z0-9_]+`.
    let js = workspace_bridge_bootstrap_js("oaDesktopBridge").unwrap();
    assert!(js.contains("window!==window.top"));
    assert!(js.contains("__oaDesktopBridge"));
    assert!(matches!(
        workspace_bridge_bootstrap_js(""),
        Err(WebViewPlatformError::InvalidBridgeChannel(_))
    ));
    assert!(matches!(
        workspace_bridge_bootstrap_js("oa'];alert(1);//"),
        Err(WebViewPlatformError::InvalidBridgeChannel(_))
    ));
    assert!(matches!(
        workspace_bridge_bootstrap_js("oa-dash"),
        Err(WebViewPlatformError::InvalidBridgeChannel(_))
    ));

    // Headless backend + WebViewHostCoordinator full lifecycle.
    let mut slot = EmbeddedWebViewSlot::new("https://hq.open-artifacts.app", false);
    let mut backend = HeadlessWebViewBackend::new();
    backend.set_mock_document_text("Open Artifacts native view for Open Artifacts docs");
    let mut coord = WebViewHostCoordinator::new(Box::new(backend));

    let att = coord.attach(&mut slot, &config).unwrap();
    assert_eq!(att.driver, PlatformWebViewDriver::Headless);
    assert!(slot.native_view.is_occupied());
    assert!(coord.is_attached());

    // Fail-closed CSP: subframe to *.open-artifacts.page blocked before apply_shell_csp.
    assert!(matches!(
        coord
            .backend_mut()
            .evaluate_navigation("https://hq.open-artifacts.page/a/1", false, false),
        NavigationDecision::Block { .. }
    ));
    coord.apply_shell_csp(
        &mut slot,
        "frame-src https://hq.open-artifacts.page; connect-src 'self' https://hq.open-artifacts.page",
        false,
    );
    assert!(matches!(
        coord
            .backend_mut()
            .evaluate_navigation("https://hq.open-artifacts.page/a/1", false, false),
        NavigationDecision::Allow { .. }
    ));

    // Window-open guard blocks Default disposition and opens external on NewWindow.
    assert!(matches!(
        coord
            .backend_mut()
            .evaluate_window_open("https://example.org", Some(WindowOpenDisposition::Default)),
        NavigationDecision::Block { .. }
    ));
    assert!(matches!(
        coord.backend_mut().evaluate_window_open(
            "https://example.org",
            Some(WindowOpenDisposition::NewWindow)
        ),
        NavigationDecision::OpenExternal { .. }
    ));

    // Subframe permission denied; top-frame fullscreen allowed.
    assert!(!coord.backend_mut().check_permission(
        ContentPermission::Fullscreen,
        false,
        "https://hq.open-artifacts.page/a/1"
    ));
    assert!(coord.backend_mut().check_permission(
        ContentPermission::Fullscreen,
        true,
        "https://hq.open-artifacts.app/a/1"
    ));

    // Strict top-frame WorkspaceBridgeRequest dispatch.
    assert!(
        coord
            .dispatch_bridge_message(
                &mut slot,
                r#"{"action":"settings"}"#,
                "https://hq.open-artifacts.page/a/1",
                false
            )
            .is_err()
    );
    assert_eq!(
        coord
            .dispatch_bridge_message(
                &mut slot,
                r#"{"action":"settings"}"#,
                "https://hq.open-artifacts.app/a/1",
                true
            )
            .unwrap(),
        WorkspaceBridgeRequest::Settings
    );

    // Host-only session cookie validation & wipe.
    let bad_cookie = DesktopWebSessionCookie {
        name: "oa_session".into(),
        value: "v".into(),
        path: "/".into(),
        http_only: true,
        secure: false,
        same_site: CookieSameSite::Lax,
        max_age_seconds: None,
    };
    assert!(coord.backend_mut().set_session_cookie(&bad_cookie).is_err());
    let good_cookie = DesktopWebSessionCookie {
        name: "__Host-oa_session".into(),
        value: "secure_session_123".into(),
        path: "/".into(),
        http_only: true,
        secure: true,
        same_site: CookieSameSite::Lax,
        max_age_seconds: Some(3600),
    };
    coord
        .backend_mut()
        .set_session_cookie(&good_cookie)
        .unwrap();
    coord.backend_mut().clear_partition_data().unwrap();

    // Find-in-page computes real matches in headless backend.
    let find1 = coord.backend_mut().find_in_page("open artifacts", true);
    assert_eq!(find1.total_matches, 2);
    assert_eq!(find1.active_match, 1);
    let find2 = coord.backend_mut().find_in_page("open artifacts", true);
    assert_eq!(find2.active_match, 2);

    coord.set_visible(&mut slot, false);
    assert!(slot.suppressed_by_overlay);
    coord.detach(&mut slot);
    assert!(!slot.native_view.is_occupied());

    // macOS, Windows, and Linux adapters enforce exact native handle types and fail-closed
    // policies (on Windows, `rune::NativeView::new()` eagerly backs a Win32 HWND).
    let mut mac = MacosWkWebViewAdapter::new();
    #[cfg(target_os = "windows")]
    assert_eq!(
        mac.attach(&slot.native_view, &config),
        Err(WebViewPlatformError::WrongHostHandleKind {
            expected: "AppKit",
            actual: NativeHostHandleKind::Win32,
        })
    );
    #[cfg(not(target_os = "windows"))]
    assert_eq!(
        mac.attach(&slot.native_view, &config),
        Err(WebViewPlatformError::HostHandleUnavailable)
    );
    let mac_plan = mac.prepare_plan(&config).unwrap();
    assert_eq!(mac_plan.data_store_uuid_string, storage.uuid_hyphenated());
    assert!(mac_plan.inject_for_main_frame_only);
    assert!(!mac_plan.allow_popups);
    assert!(
        mac.dispatch_bridge_message(
            r#"{"action":"agents"}"#,
            "https://hq.open-artifacts.page/a/1",
            false
        )
        .is_err()
    );

    let mut win = WindowsWebView2Adapter::new();
    #[cfg(target_os = "windows")]
    {
        let attached = win.attach(&slot.native_view, &config).unwrap();
        assert_eq!(attached.driver, PlatformWebViewDriver::WebView2);
        assert_eq!(attached.storage_partition, storage.partition_id);
        win.detach(&slot.native_view);
    }
    #[cfg(not(target_os = "windows"))]
    assert_eq!(
        win.attach(&slot.native_view, &config),
        Err(WebViewPlatformError::HostHandleUnavailable)
    );
    let win_plan = win
        .prepare_plan(
            &config,
            DcompVisualBinding {
                has_visual: true,
                has_device: true,
                generation: 1,
            },
        )
        .unwrap();
    assert_eq!(
        win_plan.host_mode,
        WebView2HostMode::DirectCompositionVisual
    );
    assert_eq!(win_plan.user_data_folder, storage.data_dir);
    assert!(win.sync_dcomp_binding(DcompVisualBinding {
        has_visual: true,
        has_device: true,
        generation: 2,
    }));
    assert_eq!(win.rebind_count(), 1);

    let mut linux = LinuxWebKitAdapter::new();
    #[cfg(target_os = "windows")]
    assert_eq!(
        linux.attach(&slot.native_view, &config),
        Err(WebViewPlatformError::WrongHostHandleKind {
            expected: "X11 or Wayland",
            actual: NativeHostHandleKind::Win32,
        })
    );
    #[cfg(not(target_os = "windows"))]
    assert_eq!(
        linux.attach(&slot.native_view, &config),
        Err(WebViewPlatformError::HostHandleUnavailable)
    );
    let x11_plan = linux
        .prepare_plan(&config, LinuxDisplayServer::X11)
        .unwrap();
    assert_eq!(x11_plan.driver, PlatformWebViewDriver::LinuxX11WebKit);
    assert!(x11_plan.inject_top_frame_only);
    let wayland_plan = linux
        .prepare_plan(&config, LinuxDisplayServer::Wayland)
        .unwrap();
    assert_eq!(wayland_plan.driver, PlatformWebViewDriver::LinuxWaylandWpe);
    assert_eq!(wayland_plan.cache_dir, storage.cache_dir);
}

// ---------------------------------------------------------------------------
// 10. Phase 2: `rune-update` (`ElectronYamlFeed`) + SHA-256 Mock-Server Verification
// ---------------------------------------------------------------------------

#[test]
fn updater_electron_yaml_feed_mock_server_verifies_sha256_and_transitions_state() {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    use rune_base64::STANDARD;
    use rune_update::model::{InstallKind, LinuxPkgKind, TargetArch, TargetOs, TargetPlatform};
    use sha2::{Digest, Sha512};

    use crate::state::UpdateBannerState;
    use crate::updater::{
        DesktopUpdateController, UpdateCheckOutcome, UpdaterError, is_allowed_update_asset_url,
        sha256_hex, verify_payload_sha256,
    };

    // Production release URL allowlist parity with `desktop-updater.ts` (GitHub Releases + R2).
    assert!(is_allowed_update_asset_url(
        "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v0.660.0-desktop/Open-Artifacts-0.660.0-mac-arm64.zip",
        "0.660.0",
        false,
    ));
    assert!(is_allowed_update_asset_url(
        "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v0.660.0-desktop.2/Open-Artifacts-0.660.0-win-x64-setup.exe",
        "0.660.0",
        false,
    ));
    assert!(is_allowed_update_asset_url(
        "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop/Open-Artifacts-0.660.0-mac-arm64.zip",
        "0.660.0",
        false,
    ));
    assert!(is_allowed_update_asset_url(
        "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop.2/Open-Artifacts-0.660.0-win-x64-setup.exe",
        "0.660.0",
        false,
    ));
    assert!(is_allowed_update_asset_url(
        "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop/Open-Artifacts-0.660.0-linux-x86_64.AppImage",
        "0.660.0",
        false,
    ));
    for bad in [
        "https://evil.example.com/Open-Artifacts-0.660.0-mac-arm64.zip",
        "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v0.659.0-desktop/Open-Artifacts-0.660.0-mac-arm64.zip",
        "http://downloads.open-artifacts.com/desktop/v0.660.0-desktop/Open-Artifacts-0.660.0-mac-arm64.zip",
        "https://downloads.open-artifacts.com.evil.example/desktop/v0.660.0-desktop/Open-Artifacts-0.660.0-mac-arm64.zip",
        "https://downloads.open-artifacts.com/other/v0.660.0-desktop/Open-Artifacts-0.660.0-mac-arm64.zip",
        "https://downloads.open-artifacts.com/desktop/v0.659.0-desktop/Open-Artifacts-0.660.0-mac-arm64.zip",
        "https://downloads.open-artifacts.com/desktop/desktop-stable/Open-Artifacts-0.660.0-mac-arm64.zip",
        "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop/Open-Artifacts-0.660.0-mac-arm64.zip?sig=1",
        "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop/Open-Artifacts-0.660.0-mac-arm64.zip#frag",
        "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop/../v0.660.0-desktop/Open-Artifacts-0.660.0-mac-arm64.zip",
        "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop/%2e%2e/Open-Artifacts-0.660.0-mac-arm64.zip",
        "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop/Open-Artifacts-0.660.0-mac-arm64.dmg",
    ] {
        assert!(!is_allowed_update_asset_url(bad, "0.660.0", false), "{bad}");
    }

    let payload_bytes = b"open-artifacts-desktop-rune-binary-payload-v0.660.0".to_vec();
    let payload_sha512_b64 = STANDARD.encode(Sha512::digest(&payload_bytes));
    let payload_sha256 = sha256_hex(&payload_bytes);

    // Exact block-style YAML emitted by `apps/desktop/scripts/r2-mirror.mjs` parses through
    // `rune-update`'s `ElectronYamlFeed` and passes `DesktopUpdateController::offer` + redirect rules.
    {
        use rune_update::transport::{HttpRequest, HttpResponse, Transport, TransportError};

        struct StaticFeedTransport(String);
        impl Transport for StaticFeedTransport {
            fn get(&self, _req: &HttpRequest) -> Result<HttpResponse, TransportError> {
                Ok(HttpResponse {
                    status: 200,
                    headers: Vec::new(),
                    body: Box::new(std::io::Cursor::new(self.0.as_bytes().to_vec())),
                })
            }
        }

        let r2_mac_yaml = include_str!("../../desktop/test/fixtures/r2-latest-mac.golden.yml")
            .replace("\r\n", "\n");

        let mac_ctrl = DesktopUpdateController::new(
            "0.655.0",
            "https://downloads.open-artifacts.com/desktop",
            TargetPlatform {
                os: TargetOs::Macos,
                arch: TargetArch::Aarch64,
                install: InstallKind::MacosApp,
            },
            false,
        );
        let mac_offer = mac_ctrl
            .offer(&StaticFeedTransport(r2_mac_yaml))
            .expect("R2 block-YAML latest-mac.yml should parse cleanly")
            .expect("newer R2 macOS offer should be returned");
        assert_eq!(mac_offer.version, "0.660.0");
        assert_eq!(
            mac_offer.url,
            "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop.1/Open-Artifacts-0.660.0-mac-arm64.zip"
        );
        assert!(crate::update_install::is_allowed_redirect(
            &mac_offer.url,
            false
        ));

        let r2_win_yaml =
            include_str!("../../desktop/test/fixtures/r2-latest.golden.yml").replace("\r\n", "\n");

        let win_ctrl = DesktopUpdateController::new(
            "0.655.0",
            "https://downloads.open-artifacts.com/desktop",
            TargetPlatform {
                os: TargetOs::Windows,
                arch: TargetArch::X86_64,
                install: InstallKind::WindowsBundle,
            },
            false,
        );
        let win_offer = win_ctrl
            .offer(&StaticFeedTransport(r2_win_yaml))
            .expect("R2 block-YAML latest.yml should parse cleanly")
            .expect("newer R2 Windows offer should be returned");
        assert_eq!(win_offer.version, "0.660.0");
        assert_eq!(
            win_offer.url,
            "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop.1/Open-Artifacts-0.660.0-win-x64-setup.exe"
        );
        assert!(crate::update_install::is_allowed_redirect(
            &win_offer.url,
            false
        ));

        // Rejected feed URL with signed query string must never leak the query in UpdaterError.
        let bad_win_yaml = [
            "version: 0.660.0".to_owned(),
            "files:".to_owned(),
            "  - url: https://downloads.open-artifacts.com/desktop/v0.660.0-desktop.1/Open-Artifacts-0.660.0-win-x64-setup.exe?sig=SENTINEL_QUERY_SECRET".to_owned(),
            format!("    sha512: {payload_sha512_b64}"),
            format!("    size: {}", payload_bytes.len()),
            "path: https://downloads.open-artifacts.com/desktop/v0.660.0-desktop.1/Open-Artifacts-0.660.0-win-x64-setup.exe?sig=SENTINEL_QUERY_SECRET".to_owned(),
            format!("sha512: {payload_sha512_b64}"),
            "releaseDate: '2026-12-28T17:00:00Z'".to_owned(),
            String::new(),
        ]
        .join("\n");
        let rejected_err = win_ctrl
            .offer(&StaticFeedTransport(bad_win_yaml))
            .expect_err("query-bearing R2 asset URL must be rejected");
        assert!(matches!(rejected_err, UpdaterError::DisallowedAssetUrl(_)));
        assert!(
            !rejected_err.to_string().contains("SENTINEL_QUERY_SECRET"),
            "query leaked in offer error: {rejected_err}"
        );
    }
    assert_eq!(
        verify_payload_sha256(&payload_bytes, &format!("sha256:{payload_sha256}")).unwrap(),
        payload_sha256
    );
    assert!(matches!(
        verify_payload_sha256(&payload_bytes, &"f".repeat(64)),
        Err(UpdaterError::Sha256Mismatch { .. })
    ));

    let manifest_yaml = [
        "version: 0.660.0".to_owned(),
        "files:".to_owned(),
        "  - url: Open-Artifacts-0.660.0-linux-x86_64.AppImage".to_owned(),
        format!("    sha512: {payload_sha512_b64}"),
        format!("    size: {}", payload_bytes.len()),
        "releaseDate: '2026-12-25T12:00:00.000Z'".to_owned(),
        String::new(),
    ]
    .join("\n");

    // Mock HTTP server serving valid YAML + payload, ETag 304, tampered payload, and SHA-256 mismatch.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server_yaml = manifest_yaml.clone();
    let server_payload = payload_bytes.clone();
    let server_thread = std::thread::spawn(move || {
        // 0: ctrl (0.655.0) GET /latest-linux.yml -> 200
        // 1: ctrl GET /Open-Artifacts-0.660.0-linux-x86_64.AppImage -> 200 authentic
        // 2: current_ctrl (0.660.0) GET /latest-linux.yml -> 200 ETag "v0660" (UpToDate)
        // 3: current_ctrl GET /latest-linux.yml with If-None-Match -> 304 (NotModified)
        // 4: bad_ctrl (0.655.0) GET /latest-linux.yml -> 200
        // 5: bad_ctrl GET asset -> 200 1-byte bitflip (SHA-512 Verification error)
        // 6: sha256_ctrl (0.655.0) GET /latest-linux.yml -> 200
        // 7: sha256_ctrl GET asset -> 200 authentic bytes (fails wrong pinned SHA-256)
        for step in 0..8 {
            let (mut conn, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = conn.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            match step {
                0 | 2 | 4 | 6 => {
                    assert!(
                        req.starts_with("GET /latest-linux.yml "),
                        "step {step}: {req}"
                    );
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/yaml\r\nETag: \"v0660\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{server_yaml}",
                        server_yaml.len()
                    );
                    let _ = conn.write_all(resp.as_bytes());
                }
                1 | 7 => {
                    assert!(
                        req.starts_with("GET /Open-Artifacts-0.660.0-linux-x86_64.AppImage "),
                        "step {step}: {req}"
                    );
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        server_payload.len()
                    );
                    let _ = conn.write_all(header.as_bytes());
                    let _ = conn.write_all(&server_payload);
                }
                3 => {
                    assert!(
                        req.contains("If-None-Match: \"v0660\""),
                        "expected ETag header: {req}"
                    );
                    let _ = conn.write_all(
                        b"HTTP/1.1 304 Not Modified\r\nETag: \"v0660\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                }
                5 => {
                    let mut tampered = server_payload.clone();
                    tampered[0] ^= 0xff;
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        tampered.len()
                    );
                    let _ = conn.write_all(header.as_bytes());
                    let _ = conn.write_all(&tampered);
                }
                _ => {}
            }
        }
    });

    let linux_x64 = TargetPlatform {
        os: TargetOs::Linux,
        arch: TargetArch::X86_64,
        install: InstallKind::Linux(LinuxPkgKind::AppImage),
    };
    let base_url = format!("http://127.0.0.1:{}", addr.port());

    let mut ctrl = DesktopUpdateController::new("0.655.0", &base_url, linux_x64, true);
    assert_eq!(ctrl.banner_state(), UpdateBannerState::Idle);
    let outcome = ctrl.check_and_stage_default(Some(&payload_sha256)).unwrap();
    let UpdateCheckOutcome::Ready(staged) = outcome else {
        panic!("expected Ready staged update, got {outcome:?}");
    };
    assert_eq!(staged.version, "0.660.0");
    assert_eq!(staged.sha256_hex, payload_sha256);
    assert_eq!(staged.bytes.as_slice(), payload_bytes.as_slice());
    assert!(
        std::sync::Arc::ptr_eq(&staged.bytes, &ctrl.staged_update().unwrap().bytes),
        "staged update payload should share Arc buffer without duplicating Vec<u8>"
    );
    assert_eq!(
        ctrl.banner_state(),
        UpdateBannerState::Ready {
            version: "0.660.0".into()
        }
    );

    // Current build gets UpToDate first, then NotModified on cached ETag 304.
    let mut current_ctrl = DesktopUpdateController::new("0.660.0", &base_url, linux_x64, true);
    assert_eq!(
        current_ctrl.check_and_stage_default(None).unwrap(),
        UpdateCheckOutcome::UpToDate
    );
    assert_eq!(
        current_ctrl.check_and_stage_default(None).unwrap(),
        UpdateCheckOutcome::NotModified
    );

    // Tampered payload MUST fail SHA-512 verification and NEVER transition to Ready.
    let mut bad_ctrl = DesktopUpdateController::new("0.655.0", &base_url, linux_x64, true);
    let bad_res = bad_ctrl.check_and_stage_default(Some(&payload_sha256));
    assert!(matches!(bad_res, Err(UpdaterError::Verification(_))));
    assert!(matches!(
        bad_ctrl.banner_state(),
        UpdateBannerState::Error { .. }
    ));

    // Authentic YAML SHA-512 with wrong pinned SHA-256 MUST fail with Sha256Mismatch.
    let mut sha256_ctrl = DesktopUpdateController::new("0.655.0", &base_url, linux_x64, true);
    let wrong_sha256 = "0".repeat(64);
    let sha_res = sha256_ctrl.check_and_stage_default(Some(&wrong_sha256));
    assert!(matches!(sha_res, Err(UpdaterError::Sha256Mismatch { .. })));
    assert!(matches!(
        sha256_ctrl.banner_state(),
        UpdateBannerState::Error { .. }
    ));

    server_thread.join().unwrap();
}

// ---------------------------------------------------------------------------
// 11. Phase 2 UI Copy Hygiene (Manage dialog hides internal storage partition)
// ---------------------------------------------------------------------------

#[test]
fn manage_dialog_hides_storage_partition_and_signin_has_no_jargon() {
    let mut s = AppState::default_demo();
    s.screen = DesktopScreen::Settings;
    s.settings_section = SettingsSection::Instances;
    let hq_id = s.registry.instances[0].instance_id.clone();
    s.instance_dialog = Some(InstanceDialogMode::Manage { instance_id: hq_id });

    let mut rt = Runtime::new(s, view, (1280.0, 800.0), env_light());
    rt.frame(0.0);
    let tree = rt.accessibility_json().to_string();
    assert!(
        !tree.contains("Storage partition"),
        "internal partition leaked: {tree}"
    );
    assert!(
        !tree.contains("persist:oa-"),
        "internal partition ID leaked: {tree}"
    );

    let mut signin_state = AppState::default_demo();
    signin_state.apply_scene("signin");
    let mut signin_rt = Runtime::new(signin_state, view, (900.0, 680.0), env_light());
    signin_rt.frame(0.0);
    let signin_tree = signin_rt.accessibility_json().to_string();
    assert!(!signin_tree.contains("PKCE"));
    assert!(!signin_tree.contains("S256"));
    assert!(!signin_tree.contains('—'));
}

// ---------------------------------------------------------------------------
// 12. Phase 2 R2 Security Review Regression Tests
// ---------------------------------------------------------------------------

#[test]
fn security_r2_windows_pipe_fails_closed_without_secret_and_bounds_pipe_secret_read() {
    use std::io::Cursor;

    use crate::bus_bridge::{
        exchange_bus_status_over_stream, is_windows_named_pipe_path, parse_bus_status_reply,
        parse_bus_status_reply_verified, read_pipe_secret,
    };

    let pipe = Path::new(r"\\.\pipe\oa-bus-0123456789abcdef01234567");
    assert!(is_windows_named_pipe_path(pipe));

    struct CountingDuplex {
        writes: usize,
        reply: Cursor<Vec<u8>>,
    }
    impl std::io::Read for CountingDuplex {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.reply.read(buf)
        }
    }
    impl std::io::Write for CountingDuplex {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.writes += buf.len();
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    // Passing `pipe_secret = None` for `\\.\pipe\*` MUST fail closed before touching the stream.
    let valid_status =
        "{\"v\":1,\"id\":\"status\",\"type\":\"status\",\"pid\":9,\"hub\":\"connected\"}\n";
    let mut duplex = CountingDuplex {
        writes: 0,
        reply: Cursor::new(valid_status.as_bytes().to_vec()),
    };
    let res = exchange_bus_status_over_stream(&mut duplex, pipe, None, None);
    assert!(!res.reachable);
    assert_eq!(duplex.writes, 0, "must fail closed before writing to pipe");
    assert!(res.error.as_deref().unwrap().contains("pipe-secret"));

    // Parsing a status reply for `\\.\pipe\*` without secret/nonce MUST also fail closed.
    let parsed_no_secret = parse_bus_status_reply(valid_status, pipe);
    assert!(!parsed_no_secret.reachable);
    let parsed_missing_nonce = parse_bus_status_reply_verified(
        valid_status,
        pipe,
        None,
        Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
    );
    assert!(!parsed_missing_nonce.reachable);

    // Bounded pipe-secret read rejects oversized files & symlinks, and canonicalizes home dir.
    let dir = std::env::temp_dir().join(format!("oa-rune-pipe-r2-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let real_home = dir.join("real-home");
    std::fs::create_dir_all(&real_home).unwrap();

    // Oversized file (> 256 bytes) is rejected cleanly.
    std::fs::write(real_home.join("pipe-secret"), "a".repeat(1024)).unwrap();
    assert!(read_pipe_secret(&real_home).is_err());

    let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    std::fs::write(real_home.join("pipe-secret"), format!("{secret}\n")).unwrap();
    assert_eq!(
        read_pipe_secret(&real_home).unwrap().as_deref(),
        Some(secret)
    );

    #[cfg(unix)]
    {
        use crate::bus_bridge::windows_daemon_pipe_path;
        use std::os::unix::fs::symlink;
        let linked_home = dir.join("linked-home");
        symlink(&real_home, &linked_home).unwrap();
        assert_eq!(
            windows_daemon_pipe_path(&linked_home.to_string_lossy(), secret),
            windows_daemon_pipe_path(&real_home.to_string_lossy(), secret),
            "canonicalHome normalization must resolve symlinked bus_home identically"
        );

        let symlink_secret_home = dir.join("sym-secret-home");
        std::fs::create_dir_all(&symlink_secret_home).unwrap();
        symlink(
            real_home.join("pipe-secret"),
            symlink_secret_home.join("pipe-secret"),
        )
        .unwrap();
        assert!(read_pipe_secret(&symlink_secret_home).is_err());
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn security_r2_forged_deep_link_preserves_pending_auth_and_cancel_stops_loopback() {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use crate::auth::{
        AuthError, ConsumedStateRegistry, LoopbackOAuthServer, PendingAuthSession,
        parse_desktop_web_session_cookie,
    };

    // Start a real loopback sign-in server and bind it into AppState.
    let consumed = Arc::new(Mutex::new(ConsumedStateRegistry::new()));
    let server =
        LoopbackOAuthServer::start("https://hq.open-artifacts.app", false, 300_000, consumed)
            .unwrap();
    let addr = server.local_addr();
    let first_state = server.state().to_owned();

    let mut app = AppState::default_demo();
    app.pending_auth_cancel = Some(server.cancel_handle());
    app.signin_waiting_origin = Some("https://hq.open-artifacts.app".into());
    app.pending_auth = Some(PendingAuthSession {
        handoff: server.handoff.clone(),
        target_instance_id: None,
        allow_dev_http: false,
    });

    // 1. Forged deep link arriving while loopback sign-in is pending triggers InvalidCallback
    //    before state verification and MUST leave `pending_auth` and `signin_waiting_origin` intact!
    let forged = "open-artifacts://auth/callback?code=evil_999&state=forged_state";
    let err = app
        .complete_auth_deep_link(forged, server.handoff.expires_at - 1)
        .unwrap_err();
    assert_eq!(err, AuthError::InvalidCallback);
    assert!(
        app.pending_auth.is_some(),
        "forged deep link must NOT clear pending_auth"
    );
    assert_eq!(
        app.signin_waiting_origin.as_deref(),
        Some("https://hq.open-artifacts.app")
    );
    assert!(app.pending_auth_cancel.is_some());

    // 2. Oversized header line (> 8 KiB) sent to loopback server returns 431 cleanly
    //    without OOM and leaves the listener alive!
    {
        let mut conn = TcpStream::connect(addr).unwrap();
        let huge_header = format!(
            "GET /auth/callback?code=c&state=wrong HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Huge: {}\r\n\r\n",
            "A".repeat(12_000)
        );
        let _ = conn.write_all(huge_header.as_bytes());
        let mut resp = String::new();
        let _ = conn.read_to_string(&mut resp);
        assert!(
            resp.starts_with("HTTP/1.1 431"),
            "expected 431, got: {resp}"
        );
    }

    // 3. `cancel_pending_signin()` wakes and stops the live loopback server immediately (0 sleeps).
    let wait_thread = std::thread::spawn(move || server.wait_for_callback(Duration::from_secs(10)));
    app.cancel_pending_signin();
    assert!(app.pending_auth.is_none());
    let wait_res = wait_thread.join().unwrap();
    assert_eq!(wait_res, Err(AuthError::Cancelled));

    // 4. Starting a second sign-in attempt: stale outcome from `first_state` MUST NOT clobber it!
    let second = app
        .start_signin_handoff(
            "https://artifacts.leourbina.com",
            "open-artifacts://auth/callback",
            None,
            1_000,
        )
        .unwrap();
    assert!(!app.apply_loopback_auth_outcome(&first_state, Err(AuthError::Timeout)));
    assert_eq!(
        app.pending_auth.as_ref().map(|p| p.handoff.state.as_str()),
        Some(second.state.as_str()),
        "stale loopback completion must not clobber active pending_auth"
    );
    assert_eq!(
        app.signin_waiting_origin.as_deref(),
        Some("https://artifacts.leourbina.com")
    );
    assert!(app.signin_error.is_none());

    // 5. Malformed prior `Set-Cookie` header without `=` must NOT abort parsing `__Host-oa_session`.
    let parsed = parse_desktop_web_session_cookie(
        &[
            "malformed-cookie-no-equals".into(),
            "unrelated=abc; Path=/".into(),
            "__Host-oa_session=tok_valid_77; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600"
                .into(),
        ],
        "https://hq.open-artifacts.app",
        false,
    )
    .expect("valid __Host-oa_session after malformed header must still parse");
    assert_eq!(parsed.name, "__Host-oa_session");
    assert_eq!(parsed.value, "tok_valid_77");
}

#[test]
fn security_r2_updater_enforces_payload_size_limit_before_download() {
    use std::io::{Cursor, Read, Write};
    use std::net::TcpListener;

    use rune_base64::STANDARD;
    use rune_update::model::{
        Checksum, InstallKind, LinuxPkgKind, TargetArch, TargetOs, TargetPlatform,
    };
    use sha2::{Digest, Sha512};

    use crate::state::UpdateBannerState;
    use crate::updater::{DesktopUpdateController, UpdaterError, read_verified_payload_with_limit};

    // Direct helper rejects expected_size > max_bytes without touching the stream.
    let data = vec![0x42u8; 64];
    let cs = Checksum::from_hex_sha256(&crate::updater::sha256_hex(&data)).unwrap();
    let direct_err =
        read_verified_payload_with_limit(Cursor::new(data.clone()), 64, 32, cs, |_, _| {})
            .unwrap_err();
    assert!(matches!(
        direct_err,
        UpdaterError::PayloadTooLarge { size: 64, max: 32 }
    ));

    // Controller rejects oversized manifest payload BEFORE requesting the asset URL.
    let sha512_b64 = STANDARD.encode(Sha512::digest(&data));
    let manifest_yaml = [
        "version: 0.661.0".to_owned(),
        "files:".to_owned(),
        "  - url: Open-Artifacts-0.661.0-linux-x86_64.AppImage".to_owned(),
        format!("    sha512: {sha512_b64}"),
        "    size: 64".to_owned(),
        "releaseDate: '2026-12-25T12:00:00.000Z'".to_owned(),
        String::new(),
    ]
    .join("\n");

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server_yaml = manifest_yaml.clone();
    let server_thread = std::thread::spawn(move || {
        // Expect ONLY the manifest request; asset download must NEVER be requested.
        let (mut conn, _) = listener.accept().unwrap();
        let mut buf = [0u8; 2048];
        let n = conn.read(&mut buf).unwrap_or(0);
        let req = String::from_utf8_lossy(&buf[..n]);
        assert!(
            req.starts_with("GET /latest-linux.yml "),
            "unexpected: {req}"
        );
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/yaml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{server_yaml}",
            server_yaml.len()
        );
        let _ = conn.write_all(resp.as_bytes());
    });

    let linux_x64 = TargetPlatform {
        os: TargetOs::Linux,
        arch: TargetArch::X86_64,
        install: InstallKind::Linux(LinuxPkgKind::AppImage),
    };
    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let mut ctrl = DesktopUpdateController::new("0.655.0", &base_url, linux_x64, true)
        .with_max_payload_bytes(32);
    let err = ctrl.check_and_stage_default(None).unwrap_err();
    assert!(matches!(
        err,
        UpdaterError::PayloadTooLarge { size: 64, max: 32 }
    ));
    assert!(matches!(
        ctrl.banner_state(),
        UpdateBannerState::Error { .. }
    ));
    assert!(ctrl.staged_update().is_none());

    server_thread.join().unwrap();
}

#[test]
fn security_r2_cross_instance_webview_partition_and_cookie_isolation() {
    use crate::auth::{CookieSameSite, DesktopWebSessionCookie, TokenExchangeResult};
    use crate::credentials::SessionSecret;
    use crate::webview_platform::WebViewHostCoordinator;
    use crate::webview_platform::headless::HeadlessWebViewBackend;

    let mut state = AppState::default_demo();
    state.webview_host = WebViewHostCoordinator::new(Box::new(HeadlessWebViewBackend::new()));
    state.secondary_webview_host =
        WebViewHostCoordinator::new(Box::new(HeadlessWebViewBackend::new()));
    // Clear demo folder pending changes so both instances can be signed out / removed in test.
    for folder in &mut state.folders {
        folder.pending_changes = 0;
    }
    for tm in state.tab_managers.values_mut() {
        let dirty_ids: Vec<String> = tm.snapshot().dirty_tab_ids;
        for id in dirty_ids {
            tm.mark_tab_dirty(&id, false);
        }
    }

    let hq_id = state.registry.instances[0].instance_id.clone();
    let hq_partition = state.registry.instances[0].partition(false);
    let personal_id = state.registry.instances[1].instance_id.clone();
    let personal_partition = state.registry.instances[1].partition(false);
    assert_ne!(hq_partition, personal_partition);

    // Sign in to HQ -> sets cookie strictly in HQ's partition.
    let hq_cookie = DesktopWebSessionCookie {
        name: "__Host-oa_session".into(),
        value: "hq_cookie_secret".into(),
        path: "/".into(),
        http_only: true,
        secure: true,
        same_site: CookieSameSite::Lax,
        max_age_seconds: Some(3600),
    };
    state
        .finish_signin_exchange(TokenExchangeResult {
            instance_origin: "https://hq.open-artifacts.app".into(),
            session_token: SessionSecret::new("tok_hq").unwrap(),
            token_id: None,
            web_session_cookie: Some(hq_cookie),
        })
        .unwrap();
    assert_eq!(
        state.webview_host.backend().active_partition(),
        Some(hq_partition.as_str())
    );
    assert_eq!(
        state
            .webview_host
            .backend()
            .session_cookies(&hq_partition)
            .len(),
        1
    );

    // Sign in to Personal -> `sync_active_webview(None)` switches partition BEFORE setting cookie!
    let personal_cookie = DesktopWebSessionCookie {
        name: "__Host-oa_session".into(),
        value: "personal_cookie_secret".into(),
        path: "/".into(),
        http_only: true,
        secure: true,
        same_site: CookieSameSite::Lax,
        max_age_seconds: Some(3600),
    };
    state
        .finish_signin_exchange(TokenExchangeResult {
            instance_origin: "https://artifacts.leourbina.com".into(),
            session_token: SessionSecret::new("tok_personal").unwrap(),
            token_id: None,
            web_session_cookie: Some(personal_cookie),
        })
        .unwrap();
    assert_eq!(
        state.webview_host.backend().active_partition(),
        Some(personal_partition.as_str())
    );
    assert_eq!(
        state.webview_host.backend().session_cookies(&hq_partition)[0].value,
        "hq_cookie_secret",
        "signing into Personal must NEVER overwrite HQ's partition cookie"
    );
    assert_eq!(
        state
            .webview_host
            .backend()
            .session_cookies(&personal_partition)[0]
            .value,
        "personal_cookie_secret"
    );

    // Switch back to HQ, then remove INACTIVE Personal instance: HQ's partition MUST stay intact!
    state.switch_instance(&hq_id);
    assert_eq!(
        state.webview_host.backend().active_partition(),
        Some(hq_partition.as_str())
    );
    assert!(state.confirm_remove_instance(&personal_id));
    assert_eq!(
        state.webview_host.backend().active_partition(),
        Some(hq_partition.as_str())
    );
    assert!(
        state
            .webview_host
            .backend()
            .session_cookies(&personal_partition)
            .is_empty(),
        "removed instance partition cookies must be purged"
    );
    assert_eq!(
        state
            .webview_host
            .backend()
            .session_cookies(&hq_partition)
            .len(),
        1,
        "removing inactive instance must NOT wipe active workspace partition cookies"
    );

    // Signing out HQ MUST clear HQ's webview cookies AND delete its keychain token.
    assert!(state.confirm_sign_out_instance(&hq_id));
    assert!(
        state
            .webview_host
            .backend()
            .session_cookies(&hq_partition)
            .is_empty(),
        "sign-out must purge webview cookies for signed-out instance"
    );
    assert!(
        state
            .credentials
            .read_session_token(&hq_id)
            .unwrap()
            .is_none()
    );
}

#[cfg(unix)]
#[test]
fn security_r2_sidecar_stderr_bounds_oversized_line_without_oom() {
    use std::sync::mpsc;
    use std::time::Duration;

    use crate::bus_bridge::{
        LiveSidecarSupervisor, SidecarKind, SidecarLaunchConfig, SupervisorEvent,
    };

    let dir = std::env::temp_dir().join(format!("oa-rune-stderr-r2-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let bus_home = dir.join("bus-home");
    let resources_dir = dir.join("resources");
    std::fs::create_dir_all(&bus_home).unwrap();
    std::fs::create_dir_all(resources_dir.join("runtime")).unwrap();

    // Emit a >24 KiB line without newlines followed by a normal marker line.
    let script = resources_dir.join("runtime").join("huge-stderr.sh");
    std::fs::write(
        &script,
        "head -c 24576 /dev/zero | tr '\\0' 'X' >&2\nprintf '\\nafter-huge\\n' >&2\nread _eof || true\n",
    )
    .unwrap();

    let mut cfg = SidecarLaunchConfig::new(
        SidecarKind::OaBus,
        PathBuf::from("/bin/sh"),
        resources_dir.clone(),
        "runtime/huge-stderr.sh",
        bus_home.clone(),
    );
    cfg.parent_env.insert("PATH".into(), "/usr/bin:/bin".into());

    let (tx, rx) = mpsc::channel();
    let sup = LiveSidecarSupervisor::start(cfg, move |ev| {
        let _ = tx.send(ev);
    })
    .unwrap();

    let mut saw_oversized_marker = false;
    let mut saw_after = false;
    while !(saw_oversized_marker && saw_after) {
        match rx.recv_timeout(Duration::from_secs(3)).unwrap() {
            SupervisorEvent::StderrLine { line, .. }
                if line == "[oversized diagnostic omitted]" =>
            {
                saw_oversized_marker = true;
            }
            SupervisorEvent::StderrLine { line, .. } if line == "after-huge" => {
                saw_after = true;
            }
            _ => {}
        }
    }
    sup.stop();
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 11. Phase 3: Handoff Onboarding (#5851/#5898), Two-Way Theme Sync (#4657/#5888),
//     Single-Instance Authenticated IPC, Tray Model, Native WebView Delegates & Packaging
// ---------------------------------------------------------------------------

#[test]
fn phase3_handoff_deep_link_parser_origin_validation_and_token_exchange() {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    use crate::auth::{
        AuthError, CookieSameSite, DesktopHandoffLink, DesktopWebSessionCookie,
        TokenExchangeResult, exchange_desktop_handoff_code, loopback_http_client,
        parse_desktop_handoff_link,
    };
    use crate::credentials::SessionSecret;
    use crate::state::{
        HandoffOutcome, OnboardingStep, parse_open_artifacts_deep_link_with_options,
    };

    let valid_code = "a".repeat(43);
    let link = format!(
        "open-artifacts://handoff?origin=https%3A%2F%2FTEAM.example%3A443&code={valid_code}"
    );
    let parsed = parse_desktop_handoff_link(&link, false).unwrap();
    assert_eq!(parsed.origin, "https://team.example");
    assert_eq!(parsed.code, valid_code);
    let dbg = format!("{parsed:?}");
    assert!(
        !dbg.contains(&valid_code),
        "handoff code must be redacted in Debug"
    );
    assert!(dbg.contains("<redacted>"));

    // Loopback HTTP allowed ONLY when allow_dev_http is true.
    let dev_link =
        format!("open-artifacts://handoff?origin=http%3A%2F%2F127.0.0.1%3A8787&code={valid_code}");
    assert_eq!(
        parse_desktop_handoff_link(&dev_link, false),
        Err(AuthError::InvalidHandoff)
    );
    assert_eq!(
        parse_desktop_handoff_link(&dev_link, true).unwrap().origin,
        "http://127.0.0.1:8787"
    );

    // Reject malformed, non-HTTPS, credentialed, extra-param, fragment, or hijacked links.
    let bad_links = [
        "open-artifacts://handoff?origin=https://team.example&code=short".to_owned(),
        format!("open-artifacts://handoff?origin=https://team.example&code={valid_code}&extra=1"),
        format!(
            "open-artifacts://handoff?origin=https://team.example&origin=https://evil.example&code={valid_code}"
        ),
        format!("open-artifacts://handoff?origin=http://team.example&code={valid_code}"),
        format!("open-artifacts://handoff?origin=https://user@team.example&code={valid_code}"),
        format!("open-artifacts://handoff?origin=https://team.example/path&code={valid_code}"),
        format!("open-artifacts://handoff?origin=https://team.example&code={valid_code}#frag"),
        format!("open-artifacts://handoff?origin=https://team.example\n&code={valid_code}"),
        format!("open-artifacts://handoff?origin=https://intranet&code={valid_code}"),
        format!("open-artifacts://handoff?origin=https://2130706433&code={valid_code}"),
        format!("open-artifacts://handoff?origin=https://0x7f000001&code={valid_code}"),
        format!("open-artifacts://handoff?origin=https://bad..example&code={valid_code}"),
        "open-artifacts://open?url=https://team.example/".to_owned(),
    ];
    for bad in &bad_links {
        assert_eq!(
            parse_desktop_handoff_link(bad, false),
            Err(AuthError::InvalidHandoff),
            "expected InvalidHandoff for {bad}"
        );
    }

    // Active signed-in workspace blocks foreign-origin handoff (zero hijack!) and focuses same-origin.
    let mut active_state = AppState::default_demo();
    let foreign_link = DesktopHandoffLink {
        origin: "https://evil-tenant.example".into(),
        code: "b".repeat(43),
    };
    assert_eq!(
        active_state.handle_onboarding_handoff(foreign_link),
        HandoffOutcome::Rejected(AuthError::HandoffBlocked)
    );
    assert_eq!(
        active_state.active_instance().unwrap().origin,
        "https://hq.open-artifacts.app"
    );

    let same_link = DesktopHandoffLink {
        origin: "https://hq.open-artifacts.app".into(),
        code: "c".repeat(43),
    };
    active_state.screen = DesktopScreen::Settings;
    assert_eq!(
        active_state.handle_onboarding_handoff(same_link),
        HandoffOutcome::OpenedExistingWorkspace
    );
    assert_eq!(active_state.screen, DesktopScreen::Workspace);

    // Fresh/unauthenticated shell requires explicit native OS confirmation for untrusted origins.
    let mut fresh = AppState::default_demo();
    fresh.registry = crate::instances::InstanceRegistryState::empty();
    fresh.tab_managers.clear();
    fresh.screen = DesktopScreen::SignIn;

    // Native OS dialog prompt matches shipped Electron `confirmHandoffOrigin` verbatim, defaulting to Cancel.
    let prompt = crate::auth::build_handoff_confirm_prompt("https://acme.open-artifacts.app");
    assert_eq!(
        prompt.message,
        "Sign in to https://acme.open-artifacts.app?"
    );
    assert_eq!(
        prompt.detail,
        "Open Artifacts Desktop was asked to sign in to https://acme.open-artifacts.app and connect this computer. Only continue if you clicked Open in Desktop from your own workspace."
    );
    assert_eq!(prompt.buttons, ["Cancel", "Sign in"]);
    assert_eq!(prompt.default_button_index, 0);
    assert_eq!(prompt.cancel_button_index, 0);
    let native_msg = crate::auth::NativeHandoffConfirmDialog::build_message_dialog(
        "https://acme.open-artifacts.app",
    );
    assert_eq!(native_msg.default_button_index(), Some(0));

    let untrusted_url = format!(
        "open-artifacts://handoff?origin=https%3A%2F%2Facme.open-artifacts.app&code={valid_code}"
    );
    assert!(matches!(
        parse_open_artifacts_deep_link_with_options(&untrusted_url, false),
        Some(DeepLinkTarget::Handoff(_))
    ));

    // Default headless `NativeHandoffConfirmDialog` fails closed (Cancel), never consumes the code,
    // and `last_deep_link` strictly redacts query values so `code=` is never retained in AppState.
    assert!(!fresh.handle_deep_link(&untrusted_url));
    assert!(fresh.pending_handoff.is_none());
    let stored_diag = fresh.last_deep_link.as_deref().unwrap();
    assert!(
        !stored_diag.contains(&valid_code),
        "last_deep_link must redact handoff code: {stored_diag}"
    );
    assert!(stored_diag.contains("code=%3Credacted%3E") || stored_diag.contains("code=<redacted>"));

    // Explicit Cancel via FixedHandoffConfirmDialog(false) also fails closed without consuming code.
    fresh.handoff_confirm_dialog =
        std::sync::Arc::new(crate::auth::FixedHandoffConfirmDialog(false));
    assert!(!fresh.handle_deep_link(&untrusted_url));
    assert!(fresh.pending_handoff.is_none());

    // Direct state-machine transition still reports AwaitingOriginConfirmation cleanly.
    let parsed_untrusted = parse_desktop_handoff_link(&untrusted_url, false).unwrap();
    assert_eq!(
        fresh.handle_onboarding_handoff(parsed_untrusted.clone()),
        HandoffOutcome::AwaitingOriginConfirmation {
            origin: "https://acme.open-artifacts.app".into(),
        }
    );
    fresh.reject_pending_handoff();
    assert!(fresh.pending_handoff.is_none());

    // Explicit OS dialog approval ("Sign in") consumes the single-use code once; replay fails closed.
    fresh.handoff_confirm_dialog =
        std::sync::Arc::new(crate::auth::FixedHandoffConfirmDialog(true));
    assert!(fresh.handle_deep_link(&untrusted_url));
    assert!(fresh.pending_handoff.is_none());
    assert_eq!(
        fresh.handle_onboarding_handoff(parsed_untrusted),
        HandoffOutcome::Rejected(AuthError::Replayed)
    );

    // Cold primary launch argv dispatch handles deep links and redacts secrets cleanly.
    let mut cold_state = AppState::default_demo();
    assert!(cold_state.dispatch_launch_deep_link([
        "open-artifacts-desktop",
        "--ignored",
        "open-artifacts://a/cold4997",
    ]));
    assert_eq!(
        cold_state.last_deep_link.as_deref(),
        Some("open-artifacts://a/cold4997")
    );
    assert!(
        cold_state
            .tabs_for_window(None)
            .unwrap()
            .active_tab()
            .url
            .ends_with("/a/cold4997")
    );

    // Finishing handoff stores token in OS keychain and lands cleanly on Onboarding step 1.
    let exchange = TokenExchangeResult {
        instance_origin: "https://acme.open-artifacts.app".into(),
        session_token: SessionSecret::new("oa_handoff_token_secret_123").unwrap(),
        token_id: Some("123456789ABCDEFG".into()),
        web_session_cookie: Some(DesktopWebSessionCookie {
            name: "__Host-oa_session".into(),
            value: "sess_handoff_123".into(),
            path: "/".into(),
            http_only: true,
            secure: true,
            same_site: CookieSameSite::Lax,
            max_age_seconds: Some(3600),
        }),
    };
    let inst_id = fresh.finish_handoff_exchange(exchange).unwrap();
    assert_eq!(fresh.screen, DesktopScreen::Onboarding);
    assert_eq!(fresh.onboarding_step, OnboardingStep::ConnectAiApps);
    assert_eq!(
        fresh.onboarding_origin.as_deref(),
        Some("https://acme.open-artifacts.app")
    );
    assert_eq!(
        fresh
            .credentials
            .read_session_token(&inst_id)
            .unwrap()
            .unwrap()
            .expose(),
        "oa_handoff_token_secret_123"
    );

    // Live mock HTTP exchange verifying `grant_type=handoff_code` and 302 redirect refusal.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let mock_server = thread::spawn(move || {
        use std::io::{BufRead, BufReader};

        fn read_http_req(stream: &mut std::net::TcpStream) -> String {
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut full = String::new();
            let mut content_len = 0usize;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    break;
                }
                if let Some((k, v)) = line.split_once(':')
                    && k.trim().eq_ignore_ascii_case("content-length")
                {
                    content_len = v.trim().parse().unwrap_or(0);
                }
                let done = line == "\r\n" || line == "\n";
                full.push_str(&line);
                if done {
                    break;
                }
            }
            if content_len > 0 {
                let mut body = vec![0u8; content_len];
                reader.read_exact(&mut body).unwrap();
                full.push_str(&String::from_utf8_lossy(&body));
            }
            full
        }

        // Request 1: valid 200 exchange
        if let Ok((mut stream, _)) = listener.accept() {
            let req_text = read_http_req(&mut stream);
            assert!(req_text.contains("POST /auth/desktop/token HTTP/1.1"));
            assert!(req_text.contains("grant_type=handoff_code"));
            let body = r#"{"session_token":"oa_live_handoff_tok","token_id":"ABCDEFGHJKLMNPQR"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: oa_session=live_cookie; Path=/; HttpOnly; SameSite=Lax\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
        // Request 2: 302 redirect must be refused
        if let Ok((mut stream, _)) = listener.accept() {
            let _ = read_http_req(&mut stream);
            let resp = "HTTP/1.1 302 Found\r\nLocation: https://evil.example/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let client = loopback_http_client();
    let live_link = DesktopHandoffLink {
        origin: format!("http://127.0.0.1:{}", addr.port()),
        code: "d".repeat(43),
    };
    let res = exchange_desktop_handoff_code(&client, &live_link, true).unwrap();
    assert_eq!(res.session_token.expose(), "oa_live_handoff_tok");
    assert_eq!(res.token_id.as_deref(), Some("ABCDEFGHJKLMNPQR"));
    assert_eq!(
        res.web_session_cookie.as_ref().unwrap().value,
        "live_cookie"
    );

    let redirect_err = exchange_desktop_handoff_code(&client, &live_link, true).unwrap_err();
    assert!(matches!(redirect_err, AuthError::ExchangeFailed(_)));
    mock_server.join().unwrap();
}

#[test]
fn phase3_two_way_theme_preference_sync_persistence_and_rollback() {
    use crate::theme::{ThemePreference, ThemePreferenceStore, ThemeSyncController};
    use crate::webview_platform::WebViewAttachConfig;
    use crate::webview_platform::headless::HeadlessWebViewBackend;

    let ws_origin = "https://hq.open-artifacts.app";

    // Bridge accepts both `preference` and `themePreference`, rejects both-at-once, and supports `theme-preference` query.
    assert_eq!(
        handle_workspace_bridge_message(
            r#"{"action":"theme","themePreference":"light"}"#,
            "https://hq.open-artifacts.app/settings",
            true,
            ws_origin,
        )
        .unwrap(),
        WorkspaceBridgeRequest::Theme {
            preference: WorkspaceThemePreference::Light,
        }
    );
    assert!(
        handle_workspace_bridge_message(
            r#"{"action":"theme","preference":"dark","themePreference":"light"}"#,
            "https://hq.open-artifacts.app/settings",
            true,
            ws_origin,
        )
        .is_err()
    );
    assert_eq!(
        handle_workspace_bridge_message(
            r#"{"action":"theme-preference"}"#,
            "https://hq.open-artifacts.app/settings",
            true,
            ws_origin,
        )
        .unwrap(),
        WorkspaceBridgeRequest::ThemePreference
    );

    // Safe atomic per-profile persistence + symlink/directory write refusal + strict rollback.
    let dir = std::env::temp_dir().join(format!("oa-rune-theme-p3-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let store = ThemePreferenceStore::for_profile_dir(&dir);
    assert_eq!(store.load(), ThemePreference::System);
    store.save(ThemePreference::Dark).unwrap();
    assert_eq!(store.load(), ThemePreference::Dark);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&store.path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "theme-preference file must be 0600");
    }

    // Pointing store at an existing directory forces strict write-first failure and clean rollback
    // for BOTH Desktop Settings UI and the embedded workspace bridge!
    let failing_path = dir.join("unwritable-dir");
    std::fs::create_dir_all(&failing_path).unwrap();
    let mut failing_ctrl =
        ThemeSyncController::with_store(ThemePreferenceStore::new(failing_path.clone()));
    assert_eq!(failing_ctrl.preference(), ThemePreference::System);
    assert!(
        failing_ctrl
            .set_from_desktop_ui(ThemePreference::Dark)
            .is_err()
    );
    assert_eq!(
        failing_ctrl.preference(),
        ThemePreference::System,
        "failed save must keep previous preference active"
    );
    assert!(failing_ctrl.save_error().is_some());
    assert_eq!(
        failing_ctrl.failed_preference(),
        Some(ThemePreference::Dark)
    );
    assert!(
        failing_ctrl
            .apply_from_workspace_bridge(ThemePreference::Light)
            .is_err(),
        "workspace bridge update must also enforce write-first rollback on store failure"
    );
    assert_eq!(failing_ctrl.preference(), ThemePreference::System);
    assert_eq!(
        failing_ctrl.failed_preference(),
        Some(ThemePreference::Light)
    );
    let mut failing_state = AppState::default_demo();
    failing_state.theme_sync =
        ThemeSyncController::with_store(ThemePreferenceStore::new(failing_path));
    assert!(
        failing_state
            .apply_workspace_bridge_request(
                WorkspaceBridgeRequest::Theme {
                    preference: WorkspaceThemePreference::Dark,
                },
                None,
            )
            .is_err()
    );
    assert_eq!(failing_state.theme_preference(), ThemePreference::System);

    // Full two-way sync across AppState, primary & secondary WebViews, and profile persistence.
    let mut state = AppState::default_demo();
    state.theme_sync = ThemeSyncController::with_store(store.clone());
    state.webview_host = crate::webview_platform::WebViewHostCoordinator::new(Box::new(
        HeadlessWebViewBackend::new(),
    ));
    state.secondary_webview_host = crate::webview_platform::WebViewHostCoordinator::new(Box::new(
        HeadlessWebViewBackend::new(),
    ));

    let hq_storage = PartitionStorageSpec::for_instance(
        &dir.join("partitions"),
        "https://hq.open-artifacts.app",
        false,
    )
    .unwrap();
    let hq_cfg =
        WebViewAttachConfig::validated(hq_storage, "https://hq.open-artifacts.app/", false)
            .unwrap();
    state
        .webview_host
        .attach(&mut state.webview, &hq_cfg)
        .unwrap();

    let personal_storage = PartitionStorageSpec::for_instance(
        &dir.join("partitions"),
        "https://artifacts.leourbina.com",
        false,
    )
    .unwrap();
    let personal_cfg =
        WebViewAttachConfig::validated(personal_storage, "https://artifacts.leourbina.com/", false)
            .unwrap();
    state
        .secondary_webview_host
        .attach(&mut state.secondary_webview, &personal_cfg)
        .unwrap();

    // Desktop UI -> Embedded WebViews
    state
        .set_theme_preference_from_ui(ThemePreference::Light, None)
        .unwrap();
    assert_eq!(state.theme_preference(), ThemePreference::Light);
    assert!(!state.is_dark(true));
    assert_eq!(store.load(), ThemePreference::Light);
    assert_eq!(
        state.webview_host.backend().synced_theme_preference(),
        Some(ThemePreference::Light)
    );
    assert_eq!(
        state
            .secondary_webview_host
            .backend()
            .synced_theme_preference(),
        Some(ThemePreference::Light)
    );

    // Embedded WebView -> Native Rune Chrome + Sibling WebView (without bouncing back to primary)
    let sync_state = state
        .apply_workspace_bridge_request(
            WorkspaceBridgeRequest::Theme {
                preference: WorkspaceThemePreference::Dark,
            },
            None,
        )
        .unwrap()
        .unwrap();
    assert_eq!(sync_state.theme_preference, WorkspaceThemePreference::Dark);
    assert!(sync_state.resolved_dark);
    assert!(state.is_dark(false));
    assert_eq!(store.load(), ThemePreference::Dark);
    assert_eq!(
        state
            .secondary_webview_host
            .backend()
            .synced_theme_preference(),
        Some(ThemePreference::Dark)
    );
    // Echo suppression: primary webview already holds Dark so no redundant push needed.
    assert!(state.theme_sync.take_webview_push_if_needed().is_none());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn phase3_single_instance_authenticated_ipc_and_tray_model() {
    use std::io::{Cursor, Read, Write};

    use crate::auth::ConsumedStateRegistry;
    use crate::desktop::{TrayMenuEntry, TrayMenuModel};
    use crate::single_instance::{
        ArgvLaunch, MAX_IPC_FRAME_BYTES, SingleInstanceError, SingleInstanceMessage,
        classify_launch_args, compute_ipc_mac, encode_authenticated_request, ensure_ipc_secret,
        exchange_ipc_request_over_stream, extract_deep_link_from_args, handle_ipc_stream,
        parse_and_authenticate_ipc_line, validate_forwardable_deep_link,
        windows_single_instance_pipe_path,
    };

    let dir = std::env::temp_dir().join(format!("oa-rune-ipc-p3-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let secret = ensure_ipc_secret(&dir).unwrap();
    assert_eq!(secret.len(), 64);

    // Deterministic Windows named-pipe derivation matches bus_bridge pattern.
    let pipe =
        windows_single_instance_pipe_path(Path::new(r"C:\Users\Leo\AppData\Local\OA"), &secret);
    assert!(pipe.starts_with(r"\\.\pipe\oa-desktop-"));
    assert_eq!(pipe.len(), r"\\.\pipe\oa-desktop-".len() + 24);

    // URL allowlist strictly admits only valid open-artifacts:// links.
    let valid_handoff = format!(
        "open-artifacts://handoff?origin=https%3A%2F%2Fhq.open-artifacts.app&code={}",
        "e".repeat(43)
    );
    assert!(validate_forwardable_deep_link(&valid_handoff, false).is_ok());
    assert!(validate_forwardable_deep_link("open-artifacts://a/abc123", false).is_ok());
    assert!(validate_forwardable_deep_link("open-artifacts://focus", false).is_ok());
    for evil in [
        "file:///etc/passwd",
        "https://evil.example/a/1",
        "javascript:alert(1)",
        "sh -c id",
        "open-artifacts://handoff?origin=http://evil.example&code=short",
        " open-artifacts://focus ",
        "open-artifacts://focus\n",
        "open-artifacts://fo\tcus",
        "open-artifacts://focus/",
        "open-artifacts://focus/extra/..",
        "open-artifacts://focus?token=leaked",
    ] {
        assert!(
            validate_forwardable_deep_link(evil, false).is_err(),
            "IPC must reject {evil}"
        );
    }

    assert_eq!(
        extract_deep_link_from_args(
            [
                "open-artifacts-desktop",
                "--flag",
                "https://evil.example",
                &valid_handoff
            ],
            false
        )
        .as_deref(),
        Some(valid_handoff.as_str())
    );
    assert_eq!(
        classify_launch_args(["open-artifacts-desktop"], false),
        ArgvLaunch::Plain
    );
    assert_eq!(
        classify_launch_args(["open-artifacts-desktop", "open-artifacts://focus"], false),
        ArgvLaunch::DeepLink("open-artifacts://focus".into())
    );
    for (idx, malformed) in [
        " open-artifacts://focus ",
        "open-artifacts://focus\n",
        "open-artifacts://fo\tcus",
        "open-artifacts://focus/",
        "open-artifacts://focus/extra/..",
        "open-artifacts://focus?token=leaked",
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(
            extract_deep_link_from_args(["open-artifacts-desktop", malformed], false),
            None,
            "extract_deep_link_from_args must reject {malformed}"
        );
        assert_eq!(
            classify_launch_args(["open-artifacts-desktop", malformed], false),
            ArgvLaunch::RejectedProtocol,
            "malformed protocol argv must never fall back to Plain activate: {malformed}"
        );
        let nonce_bad = format!("{:032x}", idx + 100);
        let mac_bad = compute_ipc_mac(&secret, "open-url", Some(malformed), &nonce_bad);
        let frame_bad = serde_json::json!({
            "v": 1,
            "kind": "open-url",
            "url": malformed,
            "nonce": nonce_bad,
            "mac": mac_bad,
        })
        .to_string()
            + "\n";
        let mut bad_replay = ConsumedStateRegistry::new();
        assert!(
            matches!(
                parse_and_authenticate_ipc_line(&frame_bad, &secret, false, &mut bad_replay),
                Err(SingleInstanceError::InvalidDeepLink(_))
            ),
            "IPC frame parser must reject malformed focus link: {malformed}"
        );
    }

    // Stream protocol: valid frame succeeds, forged MAC fails WITHOUT poisoning replay cache,
    // replayed nonce fails, oversized frame fails, and disallowed URL fails.
    let nonce1 = "0123456789abcdef0123456789abcdef";
    let msg = SingleInstanceMessage::OpenDeepLink(valid_handoff.clone());
    let valid_line = encode_authenticated_request(&msg, &secret, nonce1, false).unwrap();

    let mut replay_cache = ConsumedStateRegistry::new();
    let forged = format!(
        "{{\"v\":1,\"kind\":\"open-url\",\"url\":\"{valid_handoff}\",\"nonce\":\"{nonce1}\",\"mac\":\"{}\"}}\n",
        "0".repeat(64)
    );
    assert_eq!(
        parse_and_authenticate_ipc_line(&forged, &secret, false, &mut replay_cache),
        Err(SingleInstanceError::Unauthorized)
    );
    assert!(
        !replay_cache.contains(nonce1),
        "forged frame must never poison the replay registry"
    );

    // Now the legitimate frame with nonce1 succeeds once and fails on replay.
    assert_eq!(
        parse_and_authenticate_ipc_line(&valid_line, &secret, false, &mut replay_cache).unwrap(),
        msg
    );
    assert_eq!(
        parse_and_authenticate_ipc_line(&valid_line, &secret, false, &mut replay_cache),
        Err(SingleInstanceError::ReplayDetected)
    );

    // Authenticated frame carrying a disallowed command/URL is still rejected server-side.
    let nonce2 = "fedcba9876543210fedcba9876543210";
    let bad_mac = compute_ipc_mac(&secret, "open-url", Some("file:///etc/passwd"), nonce2);
    let evil_line = format!(
        "{{\"v\":1,\"kind\":\"open-url\",\"url\":\"file:///etc/passwd\",\"nonce\":\"{nonce2}\",\"mac\":\"{bad_mac}\"}}\n"
    );
    assert!(matches!(
        parse_and_authenticate_ipc_line(&evil_line, &secret, false, &mut replay_cache),
        Err(SingleInstanceError::InvalidDeepLink(_))
    ));

    // Oversized frame rejected before JSON parse.
    let huge = format!("{}\n", "x".repeat(MAX_IPC_FRAME_BYTES + 16));
    assert_eq!(
        parse_and_authenticate_ipc_line(&huge, &secret, false, &mut replay_cache),
        Err(SingleInstanceError::FrameTooLarge)
    );

    // Cross-platform duplex stream round-trip (covers Windows named-pipe framing identically).
    struct MockDuplex {
        incoming: Cursor<Vec<u8>>,
        outgoing: Vec<u8>,
    }
    impl Read for MockDuplex {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.incoming.read(buf)
        }
    }
    impl Write for MockDuplex {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.outgoing.extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    let nonce3 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let activate_req =
        encode_authenticated_request(&SingleInstanceMessage::Activate, &secret, nonce3, false)
            .unwrap();
    let mut server_stream = MockDuplex {
        incoming: Cursor::new(activate_req.into_bytes()),
        outgoing: Vec::new(),
    };
    let decoded = handle_ipc_stream(&mut server_stream, &secret, false, &mut replay_cache).unwrap();
    assert_eq!(decoded, SingleInstanceMessage::Activate);

    let mut client_stream = MockDuplex {
        incoming: Cursor::new(server_stream.outgoing),
        outgoing: Vec::new(),
    };
    let reply = exchange_ipc_request_over_stream(
        &mut client_stream,
        &SingleInstanceMessage::Activate,
        &secret,
        nonce3,
        false,
    )
    .unwrap();
    assert!(reply.ok);

    // Live Unix domain socket forwarding test (0o700 dir, 0o600 secret & socket, single-instance lock, zero sleeps).
    #[cfg(unix)]
    {
        use std::os::unix::fs::{PermissionsExt, symlink};
        use std::sync::mpsc;
        use std::time::Duration;

        use crate::single_instance::{
            IPC_SECRET_FILE, SingleInstanceIpcServer, read_ipc_secret, try_forward_to_primary,
        };

        let dir_mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700, "single-instance IPC dir must be 0700");
        let secret_mode = std::fs::metadata(dir.join(IPC_SECRET_FILE))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(
            secret_mode, 0o600,
            "single-instance ipc-secret must be 0600"
        );

        // Refuses symlinked IPC directory and symlinked ipc-secret (safe-Rust TOCTOU hardening).
        let sym_dir = dir.join("sym-ipc-dir");
        symlink(&dir, &sym_dir).unwrap();
        assert!(ensure_ipc_secret(&sym_dir).is_err());
        let sym_secret_dir = dir.join("sym-secret-holder");
        std::fs::create_dir_all(&sym_secret_dir).unwrap();
        symlink(
            dir.join(IPC_SECRET_FILE),
            sym_secret_dir.join(IPC_SECRET_FILE),
        )
        .unwrap();
        assert!(read_ipc_secret(&sym_secret_dir).is_err());

        let (tx, rx) = mpsc::channel();
        let server = SingleInstanceIpcServer::start(&dir, false, move |msg| {
            let _ = tx.send(msg);
        })
        .unwrap();

        let sock_mode = std::fs::metadata(server.endpoint_path())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(sock_mode, 0o600, "single-instance Unix socket must be 0600");

        // Second server on same dir detects live primary and returns AlreadyRunning.
        assert!(matches!(
            SingleInstanceIpcServer::start(&dir, false, |_| {}),
            Err(SingleInstanceError::AlreadyRunning)
        ));

        let fwd_reply = try_forward_to_primary(
            &dir,
            &SingleInstanceMessage::OpenDeepLink(valid_handoff.clone()),
            false,
            Duration::from_secs(2),
        )
        .unwrap();
        assert!(fwd_reply.ok);
        let received = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(received, SingleInstanceMessage::OpenDeepLink(valid_handoff));

        let sock_path = server.endpoint_path().to_path_buf();
        server.stop();
        assert!(
            !sock_path.exists(),
            "stop() must remove Unix socket cleanly"
        );
    }

    // TrayMenuModel projection from AppState.
    let mut state = AppState::default_demo();
    let model = TrayMenuModel::from_state(&state);
    assert!(model.tooltip.contains("3 live"));
    assert!(model.entries.iter().any(|e| matches!(
        e,
        TrayMenuEntry::Action { id, label } if id.starts_with("switch:") && label.contains("(Current)")
    )));
    assert!(model.entries.iter().any(|e| matches!(
        e,
        TrayMenuEntry::Action { label, .. } if label.contains("2 items need your answer")
    )));
    assert!(!model.to_tray_items().is_empty());

    state.offline = true;
    assert_eq!(
        TrayMenuModel::from_state(&state).tooltip,
        "Open Artifacts Desktop (Offline)"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn phase3_native_webview_feature_gated_delegates_and_theme_sync() {
    use crate::theme::ThemePreference;
    use crate::webview_platform::headless::HeadlessWebViewBackend;
    use crate::webview_platform::linux::{LinuxDisplayServer, LinuxWebKitAdapter};
    use crate::webview_platform::macos::MacosWkWebViewAdapter;
    use crate::webview_platform::windows::{DcompVisualBinding, WindowsWebView2Adapter};
    use crate::webview_platform::{
        BRIDGE_CHANNEL_NAME, NativeWebViewBackend, NavigationDelegateOutcome,
        NewWindowDelegateOutcome, ResponseCspObservation, ScriptMessageEvent, WebViewAttachConfig,
        WebViewLifecycleEvent, workspace_bridge_bootstrap_js,
    };

    let bootstrap = workspace_bridge_bootstrap_js(BRIDGE_CHANNEL_NAME).unwrap();
    assert!(bootstrap.contains("if(window!==window.top)return;"));
    assert!(bootstrap.contains("themePreference"));
    assert!(bootstrap.contains("reportThemePreference"));
    assert!(bootstrap.contains("oa-desktop-theme"));

    let storage = PartitionStorageSpec::for_instance(
        Path::new("/tmp/oa-p3-webview"),
        "https://hq.open-artifacts.app",
        false,
    )
    .unwrap();
    let cfg =
        WebViewAttachConfig::validated(storage, "https://hq.open-artifacts.app/library", false)
            .unwrap();

    // Prepare all 4 backends and verify identical fail-closed delegate & theme-sync contracts.
    let mut headless = HeadlessWebViewBackend::new();
    let slot = rune::NativeView::new();
    headless.attach(&slot, &cfg).unwrap();

    let mut mac = MacosWkWebViewAdapter::new();
    mac.prepare_plan(&cfg).unwrap();

    let mut win = WindowsWebView2Adapter::new();
    win.prepare_plan(
        &cfg,
        DcompVisualBinding {
            has_visual: true,
            has_device: true,
            generation: 1,
        },
    )
    .unwrap();

    let mut linux = LinuxWebKitAdapter::new();
    linux.prepare_plan(&cfg, LinuxDisplayServer::X11).unwrap();

    let backends: Vec<&mut dyn NativeWebViewBackend> =
        vec![&mut headless, &mut mac, &mut win, &mut linux];

    for backend in backends {
        // Subframe CSP header or foreign origin response MUST be ignored (fail-closed).
        assert!(!backend.on_response_headers(&ResponseCspObservation {
            url: "https://hq.open-artifacts.app/library".into(),
            is_main_frame: false,
            content_security_policy: Some(
                "frame-src https://evil.page; connect-src https://evil.page".into()
            ),
        }));
        assert!(!backend.on_response_headers(&ResponseCspObservation {
            url: "https://evil.example/library".into(),
            is_main_frame: true,
            content_security_policy: Some(
                "frame-src https://evil.page; connect-src https://evil.page".into()
            ),
        }));
        assert!(
            backend
                .policy_snapshot()
                .unwrap()
                .sandbox_iframe_origin
                .is_none()
        );

        // Main-frame response matching instance origin installs exact sandbox content host.
        assert!(backend.on_response_headers(&ResponseCspObservation {
            url: "https://hq.open-artifacts.app/a/doc1".into(),
            is_main_frame: true,
            content_security_policy: Some(
                "default-src 'self'; frame-src https://hq.open-artifacts.page; connect-src 'self' https://hq.open-artifacts.page".into()
            ),
        }));
        assert_eq!(
            backend
                .policy_snapshot()
                .unwrap()
                .sandbox_iframe_origin
                .as_deref(),
            Some("https://hq.open-artifacts.page")
        );

        // Navigation delegate allows workspace main-frame & CSP subframe, opens external for link, blocks redirects/javascript.
        assert!(matches!(
            backend.on_navigation_action("https://hq.open-artifacts.page/a/doc1", false, false),
            NavigationDelegateOutcome::Allow { .. }
        ));
        assert!(matches!(
            backend.on_navigation_action("https://docs.open-artifacts.com/", true, false),
            NavigationDelegateOutcome::CancelAndOpenExternal { .. }
        ));
        assert!(matches!(
            backend.on_navigation_action("javascript:alert(1)", false, false),
            NavigationDelegateOutcome::CancelBlocked { .. }
        ));

        // New-window delegate NEVER spawns popups; opens external only for explicit disposition.
        assert!(matches!(
            backend.on_new_window_action(
                "https://docs.open-artifacts.com/",
                Some(WindowOpenDisposition::Default),
            ),
            NewWindowDelegateOutcome::CancelBlocked { .. }
        ));
        assert!(matches!(
            backend.on_new_window_action(
                "https://docs.open-artifacts.com/",
                Some(WindowOpenDisposition::ForegroundTab),
            ),
            NewWindowDelegateOutcome::CancelAndOpenExternal { .. }
        ));

        // Script-message delegate rejects wrong channel & subframes; accepts top-frame theme sync.
        assert!(
            backend
                .on_script_message(&ScriptMessageEvent {
                    channel: "wrongChannel".into(),
                    body_json: r#"{"action":"theme","themePreference":"dark"}"#.into(),
                    sender_url: "https://hq.open-artifacts.app/settings".into(),
                    sender_is_main_frame: true,
                })
                .is_err()
        );
        assert!(
            backend
                .on_script_message(&ScriptMessageEvent {
                    channel: BRIDGE_CHANNEL_NAME.into(),
                    body_json: r#"{"action":"theme","themePreference":"dark"}"#.into(),
                    sender_url: "https://hq.open-artifacts.page/a/doc1".into(),
                    sender_is_main_frame: false,
                })
                .is_err()
        );
        assert_eq!(
            backend
                .on_script_message(&ScriptMessageEvent {
                    channel: BRIDGE_CHANNEL_NAME.into(),
                    body_json: r#"{"action":"theme","themePreference":"dark"}"#.into(),
                    sender_url: "https://hq.open-artifacts.app/settings".into(),
                    sender_is_main_frame: true,
                })
                .unwrap(),
            WorkspaceBridgeRequest::Theme {
                preference: WorkspaceThemePreference::Dark,
            }
        );

        // Theme push generates focus-preserving oa-desktop-theme JS and records lifecycle event.
        let js = backend
            .apply_theme_preference(ThemePreference::Dark)
            .unwrap();
        assert!(js.contains("__applyTheme('dark')"));
        assert_eq!(
            backend.synced_theme_preference(),
            Some(ThemePreference::Dark)
        );
        assert!(backend.lifecycle_events().iter().any(|ev| matches!(
            ev,
            WebViewLifecycleEvent::ThemeSynced {
                preference: ThemePreference::Dark
            }
        )));
    }
}

#[test]
fn phase3_headless_runtime_new_scenes_and_packaging_dry_run() {
    use crate::state::OnboardingStep;
    use crate::theme::ThemePreference;

    // 1. Onboarding #5851 3-step Desktop first-run flow (all 3 steps + exact Electron copy, no logo/host header).
    let mut state = AppState::default_demo();
    state.apply_scene("onboarding-handoff");
    let mut rt = Runtime::new(state, view, (1040.0, 720.0), env_light());
    rt.frame(0.0);
    let step1_tree = rt.accessibility_json().to_string();
    assert!(step1_tree.contains("1 Connect AI apps"));
    assert!(step1_tree.contains("2 Import memories"));
    assert!(step1_tree.contains("3 First page"));
    assert!(step1_tree.contains("Connect your AI apps"));
    assert!(step1_tree.contains("We found these on this computer."));
    assert!(step1_tree.contains("Found"));
    // All detected AI apps must render (never truncated at 4).
    assert!(step1_tree.contains("VS Code"));
    assert!(step1_tree.contains("Codex"));
    assert!(!step1_tree.contains("hq.open-artifacts.app"));
    assert!(!step1_tree.contains('—'));
    assert!(!step1_tree.contains("PKCE"));
    rt.click("onboard-continue-apps");
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.onboarding_step, OnboardingStep::ImportMemories);
    let step2_tree = rt.accessibility_json().to_string();
    assert!(step2_tree.contains("Bring what your agents should know"));
    assert!(step2_tree.contains("Optional. Nothing is sent until you review it."));
    assert!(step2_tree.contains("Scan"));
    rt.click("onboard-skip-memories");
    rt.frame(2.0 / 60.0);
    assert_eq!(rt.state.onboarding_step, OnboardingStep::FirstPage);
    let step3_tree = rt.accessibility_json().to_string();
    assert!(step3_tree.contains("Make your first page"));
    assert!(step3_tree.contains("Starter page"));
    assert!(step3_tree.contains("Copy prompt"));
    rt.click("onboard-open-workspace");
    rt.frame(3.0 / 60.0);
    assert_eq!(rt.state.screen, DesktopScreen::Workspace);

    // At the minimum window size (390x540) with 6+ (and 10 overflowing) detected apps, the
    // app list scrolls cleanly inside the card so Skip and Continue stay unclipped and clickable.
    for extra_apps in [0usize, 4usize] {
        let mut min_state = AppState::default_demo();
        min_state.apply_scene("onboarding-handoff");
        for i in 0..extra_apps {
            min_state.connectors.push(crate::state::ConnectorSummary {
                id: format!("extra-app-{i}"),
                display_name: format!("Extra AI App {}", i + 1),
                category: "Editor".into(),
                detected: true,
                receives_comments: false,
            });
        }
        assert!(
            min_state.connectors.iter().filter(|c| c.detected).count() >= 6 + extra_apps,
            "onboarding must exercise >= {} detected apps at 390x540",
            6 + extra_apps
        );
        let mut min_rt = Runtime::new(min_state, view, (390.0, 540.0), env_light());
        min_rt.frame(0.0);
        let (cx, cy) = min_rt
            .find("onboard-continue-apps")
            .expect("Continue button must lay out at 390x540");
        let (sx, sy) = min_rt
            .find("onboard-skip-apps")
            .expect("Skip button must lay out at 390x540");
        assert!(
            cx > 0.0 && cx < 390.0 && cy > 0.0 && cy + 15.0 <= 540.0,
            "Continue center ({cx}, {cy}) with extra={extra_apps} must stay cleanly inside 390x540"
        );
        assert!(
            sx > 0.0 && sx < 390.0 && sy > 0.0 && sy + 15.0 <= 540.0,
            "Skip center ({sx}, {sy}) with extra={extra_apps} must stay cleanly inside 390x540"
        );
        min_rt.try_click("onboard-continue-apps").unwrap();
        min_rt.frame(1.0 / 60.0);
        assert_eq!(min_rt.state.onboarding_step, OnboardingStep::ImportMemories);
    }

    // 2. Settings > Startup & tray Appearance picker (#4657 / #5888 verbatim copy + Retry state).
    let mut pref_state = AppState::default_demo();
    pref_state.apply_scene("settings-appearance");
    let mut pref_rt = Runtime::new(pref_state, view, (1280.0, 800.0), env_light());
    pref_rt.frame(0.0);
    let pref_tree = pref_rt.accessibility_json().to_string();
    assert!(pref_tree.contains("Startup & tray"));
    assert!(pref_tree.contains("These settings apply to this computer."));
    assert!(pref_tree.contains("Follows your system. Only on this computer."));
    assert!(!pref_tree.contains("Syncs with embedded workspace settings."));
    assert!(!pref_tree.contains("Desktop alerts"));
    assert!(!pref_tree.contains("Send test"));
    assert!(pref_tree.contains("Start Open Artifacts at login"));
    assert!(!pref_tree.contains('—'));
    assert_eq!(pref_rt.state.theme_preference(), ThemePreference::System);
    pref_rt.click("theme-dark");
    pref_rt.frame(1.0 / 60.0);
    assert_eq!(pref_rt.state.theme_preference(), ThemePreference::Dark);
    assert!(pref_rt.state.is_dark(false));
    let dark_tree = pref_rt.accessibility_json().to_string();
    assert!(dark_tree.contains("Overrides your system. Only on this computer."));
    pref_rt.click("theme-light");
    pref_rt.frame(2.0 / 60.0);
    assert_eq!(pref_rt.state.theme_preference(), ThemePreference::Light);
    assert!(!pref_rt.state.is_dark(true));

    // Appearance Retry error scene renders exact shipped Electron alert + Retry action.
    let mut err_state = AppState::default_demo();
    err_state.apply_scene("settings-appearance-error");
    let mut err_rt = Runtime::new(err_state, view, (1280.0, 800.0), env_light());
    err_rt.frame(0.0);
    let err_tree = err_rt.accessibility_json().to_string();
    assert!(err_tree.contains("Couldn’t save appearance. Your last choice is still active."));
    assert!(err_tree.contains("Retry"));
    assert!(!err_tree.contains('—'));

    // 3. Packaging script dry-run validation.
    #[cfg(unix)]
    {
        let out_dir = std::env::temp_dir().join(format!("oa-rune-pkg-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&out_dir);
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("scripts")
            .join("package-mac.sh");
        let status = std::process::Command::new("bash")
            .arg(&script)
            .args([
                "--arch",
                "arm64",
                "--version",
                "0.661.0",
                "--dry-run",
                "--out-dir",
            ])
            .arg(&out_dir)
            .status()
            .unwrap();
        assert!(status.success(), "package-mac.sh --dry-run must exit 0");
        let plist = std::fs::read_to_string(
            out_dir
                .join("Open Artifacts.app")
                .join("Contents")
                .join("Info.plist"),
        )
        .unwrap();
        assert!(plist.contains("<string>app.open-artifacts.desktop</string>"));
        assert!(plist.contains("<string>open-artifacts</string>"));
        assert!(plist.contains("<string>0.661.0</string>"));
        let _ = std::fs::remove_dir_all(&out_dir);
    }
}
