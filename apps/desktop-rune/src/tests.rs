//! Comprehensive unit, security-invariant, live Unix-socket bus bridge, and headless
//! Rune `Runtime` visual/interaction/occlusion tests for Open Artifacts Desktop (Rune).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use rune::{CloseResponse, Env, Key, KeyEvent, Mods, QuitReason, QuitResponse, Runtime, Tx};

use crate::bus_bridge::{
    BusRuntimeState, BusSupervisorMachine, build_bus_spawn_spec, parse_bus_status_reply,
    sanitize_bus_env, verify_contained_path,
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
    assert_eq!(
        slot.inspect_handle_kind(),
        NativeHostHandleKind::UnavailableHeadless
    );
    assert!(!slot.has_display_handle());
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
    assert!(resolved.ends_with("runtime/oa-bus.mjs"));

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

    let clean = sanitize_bus_env(&parent_env, Path::new("/tmp/oa-bus-home")).unwrap();
    assert_eq!(
        clean.get("OA_BUS_HOME").map(String::as_str),
        Some("/tmp/oa-bus-home")
    );
    assert_eq!(clean.get("PATH").map(String::as_str), Some("/usr/bin:/bin"));
    assert!(!clean.contains_key("NODE_OPTIONS"));
    assert!(!clean.contains_key("LD_PRELOAD"));
    assert!(!clean.contains_key("AWS_SECRET_ACCESS_KEY"));

    let spec = build_bus_spawn_spec(
        Path::new("/usr/bin/node"),
        &dir,
        "runtime/oa-bus.mjs",
        Path::new("/tmp/oa-bus-home"),
        &["daemon".into()],
        &parent_env,
        true,
    )
    .unwrap();
    assert_eq!(spec.args.last().map(String::as_str), Some("daemon"));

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
            state: "xyz123".into()
        })
    );
    assert_eq!(
        parse_open_artifacts_deep_link("https://evil.example.com/a/1"),
        None
    );
    assert!(rt.state.handle_deep_link("open-artifacts://a/rune4997"));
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
