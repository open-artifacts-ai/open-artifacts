//! Phase 4 (#4997): Day-One Context Bootstrap (`#5643` / `#5884` parity) and local stdio MCP
//! connector relay status (`#5309` / `#5900` parity).

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};

use crate::bus_bridge::{
    BoundedRunError, BusSpawnSpec, LocalStdioRelayStatus, LocalStdioWritePolicy,
    MAX_LOCAL_STDIO_REGISTRY_BYTES, bounded_run_channel, installed_helper_spec,
    read_local_stdio_registry, run_bounded_command,
};
use crate::credentials::SessionSecret;
use crate::memory_bootstrap::{
    DistillOutcome, ImportStep, MemoryBootstrap, MemorySession, ReceiptOutcome, ScanError,
    SourceStatus, authorized_request, classify_distill, classify_receipt, detect_local_sources,
    parse_desktop_flags, parse_scan_output, scan_args,
};
use crate::state::{AppState, DesktopScreen};

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let mut raw = [0u8; 8];
        rune_rand::fill_os_random(&mut raw).unwrap();
        let path =
            std::env::temp_dir().join(format!("oa-rune-p4-{tag}-{:016x}", u64::from_le_bytes(raw)));
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn packet(signals: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "version": 1,
        "generatedAt": "2026-12-25T00:00:00.000Z",
        "since": "2026-09-26T00:00:00.000Z",
        "until": "2026-12-25T00:00:00.000Z",
        "redaction": { "applied": true, "count": 1 },
        "provenance": {
            "sessions": 3,
            "files": 3,
            "harnesses": [{ "harness": "claude-code", "sessions": 3, "files": 3 }]
        },
        "signals": signals
    }))
    .unwrap()
}

fn two_signals() -> Value {
    json!([
        {
            "kind": "preference",
            "text": "I prefer pnpm. Token [REDACTED:secret]",
            "project": "github.com/acme/site",
            "harnesses": ["claude-code"],
            "occurrences": 2
        },
        { "kind": "correction", "text": "never force push", "harnesses": ["codex"] }
    ])
}

// ---------------------------------------------------------------------------
// Local source detection (metadata only)
// ---------------------------------------------------------------------------

#[test]
fn detect_counts_recent_session_files_without_reading_them() {
    let home = TempDir::new("detect");
    let claude = home.path().join(".claude/projects/p");
    fs::create_dir_all(claude.join("subagents")).unwrap();
    fs::write(claude.join("a.jsonl"), "x").unwrap();
    fs::write(claude.join("b.jsonl"), "x").unwrap();
    fs::write(claude.join("notes.txt"), "x").unwrap();
    fs::write(claude.join("subagents/c.jsonl"), "x").unwrap();

    let sources = detect_local_sources(home.path(), &BTreeMap::new(), 90, SystemTime::now());
    let claude = sources.iter().find(|s| s.harness == "claude-code").unwrap();
    assert_eq!(claude.sessions, 2);
    assert_eq!(claude.status, SourceStatus::Read);
    assert_eq!(claude.display_name, "Claude Code");
    let names: Vec<_> = sources.iter().map(|s| s.harness).collect();
    assert_eq!(
        names,
        [
            "claude-code",
            "codex",
            "antigravity",
            "opencode",
            "cursor",
            "gemini-cli"
        ],
        "extra harnesses show only when they have sessions"
    );

    let later = SystemTime::now() + Duration::from_secs(100 * 86_400);
    let old = detect_local_sources(home.path(), &BTreeMap::new(), 90, later);
    assert!(old.iter().all(|s| s.sessions == 0));
}

#[cfg(unix)]
#[test]
fn detect_never_follows_symlinks() {
    let home = TempDir::new("detect-link");
    let outside = TempDir::new("detect-outside");
    fs::write(outside.path().join("s.jsonl"), "x").unwrap();
    fs::create_dir_all(home.path().join(".codex")).unwrap();
    std::os::unix::fs::symlink(outside.path(), home.path().join(".codex/sessions")).unwrap();
    let sources = detect_local_sources(home.path(), &BTreeMap::new(), 90, SystemTime::now());
    assert_eq!(sources.iter().map(|s| s.sessions).sum::<usize>(), 0);
}

// ---------------------------------------------------------------------------
// oa-bus scan contract
// ---------------------------------------------------------------------------

#[test]
fn scan_args_pin_the_oa_bus_memory_scan_command() {
    assert_eq!(
        scan_args(&["claude-code".into(), "codex".into()], 30, true),
        [
            "scan",
            "--memories",
            "--json",
            "--since",
            "30d",
            "--harnesses",
            "claude-code,codex",
            "--transcripts-only"
        ]
    );
    assert!(!scan_args(&["codex".into()], 7, false).contains(&"--transcripts-only".into()));
}

#[test]
fn scan_output_requires_verified_redaction_and_signals() {
    let mut raw: Value = serde_json::from_slice(&packet(two_signals())).unwrap();
    raw["redaction"]["applied"] = json!(false);
    assert_eq!(
        parse_scan_output(&serde_json::to_vec(&raw).unwrap()).unwrap_err(),
        ScanError::RedactionUnverified
    );
    assert_eq!(
        parse_scan_output(&packet(json!([]))).unwrap_err(),
        ScanError::NoSignals
    );
    assert_eq!(
        parse_scan_output(b"usage: oa-bus").unwrap_err(),
        ScanError::Failed
    );
}

#[test]
fn scan_preview_matches_electron_labels_and_grouping() {
    let scan = parse_scan_output(&packet(json!([
        { "kind": "rule", "text": "# Style\nBe brief", "harnesses": ["claude-code"] },
        { "kind": "rule", "text": "Use tabs", "harnesses": ["claude-code"] },
        { "kind": "preference", "text": "I prefer pnpm [REDACTED]", "project": "github.com/acme/site",
          "harnesses": ["codex"], "occurrences": 1 }
    ])))
    .unwrap();
    assert_eq!(scan.items.len(), 2, "adjacent rules group into one source");
    assert_eq!(scan.items[0].title, "Style");
    assert_eq!(scan.items[0].source_label, "Claude Code · Instructions");
    assert_eq!(scan.items[0].signal_indices, [0, 1]);
    assert_eq!(scan.items[0].excerpt_count, 2);
    assert_eq!(scan.items[1].source_label, "Codex · 1 session");
    assert_eq!(scan.items[1].project.as_deref(), Some("site"));
    assert!(scan.items[1].masked);
}

// ---------------------------------------------------------------------------
// HTTP outcome classification (#5884)
// ---------------------------------------------------------------------------

fn err_body(code: &str, reason: Option<&str>) -> Vec<u8> {
    let mut error = json!({ "code": code, "message": "server says" });
    if let Some(reason) = reason {
        error["details"] = json!({ "reason": reason });
    }
    serde_json::to_vec(&json!({ "error": error })).unwrap()
}

#[test]
fn distill_503_and_500_keep_or_drop_the_receipt_like_electron() {
    let kind = |status, body: &[u8]| classify_distill(status, body);
    assert_eq!(
        kind(503, &err_body("ai_unavailable", None)),
        DistillOutcome::ProcessingUnavailable
    );
    for (status, code) in [
        (503, "internal"),
        (503, "cpu_limit"),
        (502, "x"),
        (504, "x"),
    ] {
        assert!(matches!(
            kind(status, &err_body(code, None)),
            DistillOutcome::ReceiptPending(_)
        ));
    }
    assert!(matches!(
        kind(500, &err_body("internal", None)),
        DistillOutcome::ReceiptPending(_)
    ));
    assert_eq!(
        kind(500, &err_body("internal", Some("receipt_failed"))),
        DistillOutcome::ServerError("server says".into())
    );
}

#[test]
fn distill_409_404_and_success_classify() {
    assert!(matches!(
        classify_distill(409, &err_body("conflict", Some("receipt_in_flight"))),
        DistillOutcome::ReceiptPending(_)
    ));
    assert_eq!(
        classify_distill(409, &err_body("conflict", Some("batch_full"))),
        DistillOutcome::BatchFull
    );
    assert_eq!(
        classify_distill(404, &err_body("not_found", None)),
        DistillOutcome::ProcessingUnavailable
    );
    assert_eq!(
        classify_distill(200, br#"{"receiptId":"rec_abc12345","pending":2}"#),
        DistillOutcome::Confirmed {
            receipt_id: Some("rec_abc12345".into()),
            pending: 2
        }
    );
    assert!(matches!(
        classify_distill(200, b"<html>"),
        DistillOutcome::ReceiptPending(_)
    ));
}

#[test]
fn receipt_status_classifies() {
    assert_eq!(classify_receipt(404, b""), ReceiptOutcome::NotFound);
    assert_eq!(classify_receipt(500, b""), ReceiptOutcome::Unavailable);
    assert_eq!(classify_receipt(503, b""), ReceiptOutcome::Unavailable);
    assert_eq!(
        classify_receipt(200, br#"{"status":"completed","result":{"pending":3}}"#),
        ReceiptOutcome::Completed { pending: 3 }
    );
    assert_eq!(
        classify_receipt(200, br#"{"status":"pending"}"#),
        ReceiptOutcome::Pending
    );
}

#[test]
fn desktop_flags_gate_on_memory_and_bootstrap_and_fail_closed() {
    let on = br#"{"flags":{"memory.enabled":true,"onboarding.context_bootstrap":true,"agents.hosted_ai":true},"instance":{"hosted":true}}"#;
    let flags = parse_desktop_flags(200, on).unwrap();
    assert!(flags.context_bootstrap && flags.memory_distill && flags.hosted);
    let guest = br#"{"flags":{"memory.enabled":true,"onboarding.context_bootstrap":true},"user":{"role":"guest"}}"#;
    assert!(!parse_desktop_flags(200, guest).unwrap().context_bootstrap);
    assert!(!parse_desktop_flags(401, b"").unwrap().context_bootstrap);
    assert!(
        parse_desktop_flags(503, b"").is_none(),
        "outage keeps state"
    );
}

// ---------------------------------------------------------------------------
// Import state machine
// ---------------------------------------------------------------------------

fn scanned() -> MemoryBootstrap {
    let mut m = MemoryBootstrap::default();
    m.flags.context_bootstrap = true;
    m.flags.memory_distill = true;
    let ticket = m.begin_detect();
    let home = TempDir::new("sm");
    fs::create_dir_all(home.path().join(".claude/projects/p")).unwrap();
    fs::write(home.path().join(".claude/projects/p/a.jsonl"), "x").unwrap();
    m.apply_detect(
        ticket,
        detect_local_sources(home.path(), &BTreeMap::new(), 90, SystemTime::now()),
    );
    let job = m.begin_scan().expect("scan job");
    assert_eq!(job.harnesses, ["claude-code"]);
    assert_eq!(m.step, ImportStep::Scan);
    m.apply_scan(job.ticket, parse_scan_output(&packet(two_signals())));
    assert_eq!(m.step, ImportStep::Preview);
    m
}

#[test]
fn submit_sends_only_kept_signals() {
    let mut m = scanned();
    let first = m.items[0].id.clone();
    m.remove_excerpt(&first);
    let job = m.begin_submit().expect("submit job");
    let body: Value = serde_json::from_slice(&job.body).unwrap();
    assert_eq!(body["signals"].as_array().unwrap().len(), 1);
    assert_eq!(body["signals"][0]["text"], "never force push");
    assert_eq!(m.step, ImportStep::Distill);
    assert!(m.begin_submit().is_none(), "no double send");
}

#[test]
fn unconfirmed_submit_holds_a_ram_receipt_that_blocks_a_new_scan() {
    let mut m = scanned();
    let job = m.begin_submit().unwrap();
    m.apply_distill(job.ticket, DistillOutcome::ReceiptPending("dropped".into()));
    assert_eq!(m.step, ImportStep::Start);
    assert_eq!(m.pending_receipt.as_deref(), Some(job.receipt_id.as_str()));
    assert!(m.begin_scan().is_none());

    let check = m.begin_check().unwrap();
    m.apply_receipt(check.ticket, ReceiptOutcome::Unavailable);
    assert!(m.pending_receipt.is_some(), "outage keeps the receipt");
    let check = m.begin_check().unwrap();
    m.apply_receipt(check.ticket, ReceiptOutcome::Completed { pending: 2 });
    assert_eq!(m.step, ImportStep::Ready);
    assert!(m.pending_receipt.is_none());
}

#[test]
fn stop_waiting_keeps_the_receipt_and_ignores_the_late_reply() {
    let mut m = scanned();
    let job = m.begin_submit().unwrap();
    m.stop_waiting();
    m.apply_distill(
        job.ticket,
        DistillOutcome::Confirmed {
            receipt_id: None,
            pending: 1,
        },
    );
    assert_eq!(m.step, ImportStep::Start);
    assert!(m.pending_receipt.is_some());
}

#[test]
fn reset_drops_excerpts_receipt_and_in_flight_results() {
    let mut m = scanned();
    let job = m.begin_submit().unwrap();
    m.reset();
    m.apply_distill(job.ticket, DistillOutcome::ReceiptPending("late".into()));
    assert_eq!(m.step, ImportStep::Start);
    assert!(m.items.is_empty() && m.pending_receipt.is_none());
    assert!(!m.flags.context_bootstrap);
}

#[test]
fn workspace_switch_and_sign_out_reset_the_import() {
    let mut s = AppState::default_demo();
    let first = s.registry.active_instance_id.clone().unwrap();
    let other = s
        .registry
        .instances
        .iter()
        .find(|i| i.instance_id != first)
        .unwrap()
        .instance_id
        .clone();
    s.memory = scanned();
    s.screen = DesktopScreen::MemoryImport;
    s.switch_instance(&other);
    assert!(s.memory.items.is_empty());
    assert_eq!(s.screen, DesktopScreen::Workspace);

    s.memory = scanned();
    s.folders.clear();
    s.tab_managers.clear();
    assert!(s.confirm_sign_out_instance(&other));
    assert!(s.memory.items.is_empty());
}

#[test]
fn starting_a_job_without_a_session_token_fails_closed() {
    let mut s = AppState::default_demo();
    s.memory = scanned();
    assert!(
        s.memory_session().is_none(),
        "no stored token in the demo store"
    );
    assert!(s.memory.items.is_empty());
    assert_eq!(
        s.memory.notice.as_ref().map(|n| n.0.as_str()),
        Some("Sign in to a workspace first.")
    );
}

// ---------------------------------------------------------------------------
// Bounded helper execution
// ---------------------------------------------------------------------------

#[cfg(unix)]
fn sh(script: &str) -> BusSpawnSpec {
    BusSpawnSpec {
        command: PathBuf::from("/bin/sh"),
        args: vec!["-c".into(), script.into()],
        env: BTreeMap::from([("PATH".into(), "/bin:/usr/bin".into())]),
    }
}

#[cfg(unix)]
#[test]
fn bounded_run_caps_output_times_out_and_cancels() {
    let run = |script: &str, max: usize, timeout: Duration| {
        let (_cancel, waiter) = bounded_run_channel();
        run_bounded_command(&sh(script), Path::new("/"), max, timeout, waiter)
    };
    let long = Duration::from_secs(30);
    assert_eq!(run("printf hello", 16, long).unwrap(), b"hello");
    assert_eq!(
        run("printf 0123456789", 4, long).unwrap_err(),
        BoundedRunError::TooLarge
    );
    assert_eq!(
        run("exit 3", 16, long).unwrap_err(),
        BoundedRunError::Failed
    );
    assert_eq!(
        run("exec tail -f /dev/null", 16, Duration::from_millis(100)).unwrap_err(),
        BoundedRunError::TimedOut
    );
    let (cancel, waiter) = bounded_run_channel();
    cancel.cancel();
    assert_eq!(
        run_bounded_command(
            &sh("exec tail -f /dev/null"),
            Path::new("/"),
            16,
            long,
            waiter
        )
        .unwrap_err(),
        BoundedRunError::Cancelled
    );
}

#[test]
fn helper_spec_is_only_the_installed_desktop_launcher() {
    let home = TempDir::new("helper");
    assert!(installed_helper_spec(home.path(), &[], &BTreeMap::new()).is_err());
    let dir = home.path().join("runtime/desktop");
    fs::create_dir_all(&dir).unwrap();
    let node = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
    fs::write(&node, "x").unwrap();
    fs::write(dir.join("oa-bus.mjs"), "x").unwrap();
    #[cfg(unix)]
    for private in [home.path().join("runtime"), dir.clone()] {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(private, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let env = BTreeMap::from([
        ("CODEX_HOME".to_string(), "/tmp/codex".to_string()),
        ("AWS_SECRET_ACCESS_KEY".to_string(), "no".to_string()),
    ]);
    let spec = installed_helper_spec(home.path(), &["scan".into()], &env).unwrap();
    assert!(spec.command.ends_with(node.file_name().unwrap()));
    assert!(spec.args[0].ends_with("oa-bus.mjs"));
    assert_eq!(spec.args[1], "scan");
    assert_eq!(spec.env.get("CODEX_HOME").unwrap(), "/tmp/codex");
    assert!(!spec.env.contains_key("AWS_SECRET_ACCESS_KEY"));
}

// ---------------------------------------------------------------------------
// Local stdio connector relay status (read-only)
// ---------------------------------------------------------------------------

fn write_registry(home: &Path, body: &str) {
    let path = home.join("local-stdio-connectors.json");
    fs::write(&path, body).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    }
}

fn registry_json() -> String {
    let rec = |id: &str, origin: &str, policy: &str| {
        json!({
            "id": id, "slug": id, "name": format!("Tool {id}"), "instanceOrigin": origin,
            "command": "/usr/bin/secret-tool", "args": ["--token=s3cret"],
            "env": { "API_KEY": "s3cret" }, "writePolicy": policy, "enabled": true,
            "createdAt": "2026-12-01T00:00:00.000Z", "updatedAt": "2026-12-01T00:00:00.000Z"
        })
    };
    json!({ "version": 1, "connectors": [
        rec("a", "https://hq.open-artifacts.app", "ask_to_write"),
        rec("b", "https://other.example.com", "allow_writes"),
        rec("c", "https://hq.open-artifacts.app", "surprise"),
    ]})
    .to_string()
}

#[test]
fn stdio_status_is_origin_scoped_and_carries_no_command_args_or_env() {
    let home = TempDir::new("stdio");
    assert_eq!(
        read_local_stdio_registry(home.path(), "https://hq.open-artifacts.app", true),
        LocalStdioRelayStatus::None
    );
    write_registry(home.path(), &registry_json());
    let status = read_local_stdio_registry(home.path(), "https://hq.open-artifacts.app", true);
    let LocalStdioRelayStatus::Configured {
        connectors,
        helper_running,
    } = &status
    else {
        panic!("expected configured, got {status:?}");
    };
    assert!(*helper_running);
    assert_eq!(connectors.len(), 2);
    assert_eq!(
        connectors[0].write_policy,
        LocalStdioWritePolicy::AskToWrite
    );
    assert_eq!(
        connectors[1].write_policy,
        LocalStdioWritePolicy::AskToWrite,
        "unknown policy fails closed to ask_to_write"
    );
    let debug = format!("{status:?}");
    assert!(!debug.contains("s3cret") && !debug.contains("secret-tool"));
}

#[test]
fn stdio_registry_over_the_size_cap_is_refused() {
    let home = TempDir::new("stdio-big");
    write_registry(
        home.path(),
        &" ".repeat(MAX_LOCAL_STDIO_REGISTRY_BYTES as usize + 1),
    );
    assert_eq!(
        read_local_stdio_registry(home.path(), "https://hq.open-artifacts.app", true),
        LocalStdioRelayStatus::Unreadable
    );
}

#[cfg(unix)]
#[test]
fn stdio_registry_symlink_or_shared_permissions_are_refused() {
    use std::os::unix::fs::PermissionsExt;
    let home = TempDir::new("stdio-link");
    write_registry(home.path(), &registry_json());
    let path = home.path().join("local-stdio-connectors.json");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    let origin = "https://hq.open-artifacts.app";
    assert_eq!(
        read_local_stdio_registry(home.path(), origin, true),
        LocalStdioRelayStatus::Unreadable
    );
    let real = home.path().join("real.json");
    fs::rename(&path, &real).unwrap();
    std::os::unix::fs::symlink(&real, &path).unwrap();
    assert_eq!(
        read_local_stdio_registry(home.path(), origin, true),
        LocalStdioRelayStatus::Unreadable
    );
}

#[test]
fn stdio_status_is_cleared_on_sign_out_and_shutdown() {
    let home = TempDir::new("stdio-state");
    write_registry(home.path(), &registry_json());
    let mut s = AppState::default_demo();
    s.bus_home = Some(home.path().to_path_buf());
    s.refresh_local_stdio_status();
    assert!(matches!(
        s.local_stdio,
        LocalStdioRelayStatus::Configured { .. }
    ));
    let active = s.registry.active_instance_id.clone().unwrap();
    s.folders.clear();
    s.tab_managers.clear();
    assert!(s.confirm_sign_out_instance(&active));
    assert_eq!(s.local_stdio, LocalStdioRelayStatus::None);
}

#[test]
fn import_screen_opens_only_when_the_workspace_enables_it() {
    let mut s = AppState::default_demo();
    s.open_memory_import();
    assert_ne!(s.screen, DesktopScreen::MemoryImport, "flags default off");
    s.memory.flags.context_bootstrap = true;
    s.open_memory_import();
    assert_eq!(s.screen, DesktopScreen::MemoryImport);
    s.open_memory_page("/memory/review");
    assert_eq!(s.screen, DesktopScreen::Workspace);
}

// ---------------------------------------------------------------------------
// R2 review findings
// ---------------------------------------------------------------------------

#[test]
fn workspace_clients_can_speak_https() {
    let workspace = crate::auth::tls_http_client(rune_http::ClientConfig::new());
    assert!(format!("{workspace:?}").contains("has_tls: true"));
    let exchange = crate::auth::loopback_http_client();
    assert!(format!("{exchange:?}").contains("has_tls: true"));
}

#[test]
fn authorized_request_sends_bearer_and_idempotency_key_and_never_follows_redirects() {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream);
        let mut head = String::new();
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
            head.push_str(&line.to_ascii_lowercase());
        }
        let mut body = [0u8; 2];
        reader.read_exact(&mut body).unwrap();
        reader
            .get_mut()
            .write_all(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .unwrap();
        head
    });
    let session = MemorySession {
        origin,
        token: SessionSecret::new("tok_abc").unwrap(),
    };
    let (status, _) = authorized_request(
        &session,
        "/api/v1/memory/proposals/distill",
        Some((b"{}", "rec_0123456789")),
        Duration::from_secs(5),
    );
    assert_eq!(status, 302);
    let head = server.join().unwrap();
    assert!(head.contains("authorization: bearer tok_abc"));
    assert!(head.contains("idempotency-key: rec_0123456789"));
}

#[test]
fn a_days_change_cannot_wedge_a_receipt_check() {
    let mut m = scanned();
    let job = m.begin_submit().unwrap();
    m.apply_distill(job.ticket, DistillOutcome::ReceiptPending("x".into()));
    let check = m.begin_check().unwrap();
    let _newer = m.begin_detect();
    m.apply_receipt(check.ticket, ReceiptOutcome::Pending);
    assert!(!m.checking);
}

#[test]
fn a_receipt_check_cannot_wedge_detection() {
    let mut m = scanned();
    let job = m.begin_submit().unwrap();
    m.apply_distill(job.ticket, DistillOutcome::ReceiptPending("x".into()));
    let detect = m.begin_detect();
    m.begin_check().unwrap();
    m.apply_detect(detect, Vec::new());
    assert!(!m.detecting);
}

#[test]
fn reopening_during_distill_still_receives_the_result() {
    let mut m = scanned();
    let job = m.begin_submit().unwrap();
    assert!(
        m.pending_receipt.is_some(),
        "held from the moment of sending"
    );
    let _reopen = m.begin_detect();
    m.apply_distill(
        job.ticket,
        DistillOutcome::Confirmed {
            receipt_id: None,
            pending: 1,
        },
    );
    assert_eq!(m.step, ImportStep::Ready);
    assert!(m.pending_receipt.is_none());
}

#[test]
fn identical_excerpts_reuse_one_receipt_key_across_restarts() {
    let first = scanned().begin_submit().unwrap().receipt_id;
    let mut after_restart = scanned();
    let job = after_restart.begin_submit().unwrap();
    assert_eq!(job.receipt_id, first);

    after_restart.apply_distill(job.ticket, DistillOutcome::ServerError("no".into()));
    let retry = after_restart.begin_submit().unwrap().receipt_id;
    assert_ne!(retry, first, "a confirmed failure gets a fresh key");

    let mut fewer = scanned();
    let id = fewer.items[0].id.clone();
    fewer.remove_excerpt(&id);
    assert_ne!(fewer.begin_submit().unwrap().receipt_id, first);
}

#[cfg(unix)]
#[test]
fn cancelling_or_dropping_the_handle_kills_the_child() {
    let dir = TempDir::new("cancel");
    let fifo_free = dir.path().to_path_buf();
    let (cancel, waiter) = bounded_run_channel();
    drop(cancel);
    assert_eq!(
        run_bounded_command(
            &sh("exec tail -f /dev/null"),
            &fifo_free,
            16,
            Duration::from_secs(30),
            waiter
        )
        .unwrap_err(),
        BoundedRunError::Cancelled
    );
}

#[cfg(unix)]
#[test]
fn helper_folders_must_be_private_real_directories() {
    use std::os::unix::fs::PermissionsExt;
    let home = TempDir::new("helper-perms");
    let dir = home.path().join("runtime/desktop");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("node"), "x").unwrap();
    fs::write(dir.join("oa-bus.mjs"), "x").unwrap();
    let mode = |path: &Path, m| fs::set_permissions(path, fs::Permissions::from_mode(m)).unwrap();
    mode(&home.path().join("runtime"), 0o700);
    mode(&dir, 0o777);
    assert!(installed_helper_spec(home.path(), &[], &BTreeMap::new()).is_err());
    mode(&dir, 0o700);
    assert!(installed_helper_spec(home.path(), &[], &BTreeMap::new()).is_ok());
}

#[test]
fn a_replayed_failure_is_a_failure_so_the_next_try_gets_a_new_key() {
    let body = br#"{"error":{"code":"ai_unavailable","message":"Draft failed.","details":{"reason":"receipt_failed"}}}"#;
    assert_eq!(
        classify_distill(503, body),
        DistillOutcome::ServerError("Draft failed.".into())
    );
}

#[test]
fn the_long_source_hint_follows_the_scroll_only_once_it_moves() {
    let mut m = scanned();
    m.note_scroll("a", 0.0, 0.0);
    assert_eq!(m.scroll_hint("a"), "Scroll to read the full text");
    m.note_scroll("a", 10.0, 100.0);
    assert_eq!(m.scroll_hint("a"), "More below");
    m.note_scroll("a", 98.0, 100.0);
    assert_eq!(m.scroll_hint("a"), "End of source");
    m.note_scroll("a", 0.0, 100.0);
    assert_eq!(m.scroll_hint("a"), "More below");
}
