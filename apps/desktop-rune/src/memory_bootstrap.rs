//! Day-One Context Bootstrap (`#5643` / `#5884`): local source detection, the `oa-bus`
//! scan contract, the redacted preview, outcome classification and the import state machine.
//! Ported from `apps/desktop/src/main/memory-bootstrap.ts` and
//! `apps/desktop/src/renderer/components/MemoryBootstrapView.tsx`.
//!
//! Excerpts and the pending receipt live in RAM only.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use rune_http::{ClientConfig, Request};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::auth::tls_http_client;
use crate::bus_bridge::BoundedRunCancel;
use crate::credentials::SessionSecret;

pub const PACKET_MAX_BYTES: usize = 64 * 1024;
pub const PACKET_MAX_SIGNALS: usize = 200;
/// Ceiling for one scan's stdout: the packet cap plus JSON escaping headroom.
pub const SCAN_STDOUT_MAX_BYTES: usize = 512 * 1024;
pub const SCAN_TIMEOUT: Duration = Duration::from_secs(120);
pub const DISTILL_TIMEOUT: Duration = Duration::from_secs(60);
pub const RECEIPT_TIMEOUT: Duration = Duration::from_secs(15);
pub const DAY_OPTIONS: [u32; 3] = [7, 30, 90];
const MAX_RESPONSE_BYTES: usize = 256 * 1024;
const MAX_WALK_ENTRIES: usize = 20_000;
const MAX_DETECT_FILES: usize = 400;
const MAX_EXCERPT_CHUNK_CHARS: usize = 600;

const CORE_HARNESSES: [&str; 6] = [
    "claude-code",
    "codex",
    "antigravity",
    "opencode",
    "cursor",
    "gemini-cli",
];
const EXTRA_HARNESSES: [&str; 3] = ["pi", "kimi-code", "opentraces"];

pub fn display_harness_name(harness: &str) -> String {
    match harness {
        "claude-code" => "Claude Code",
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        "opencode" => "OpenCode",
        "cursor" => "Cursor",
        "gemini-cli" => "Gemini CLI",
        "pi" => "Pi",
        "kimi-code" => "Kimi Code",
        "opentraces" => "OpenTraces",
        other => return other.to_owned(),
    }
    .to_owned()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceStatus {
    Read,
    Empty,
    Missing,
    Denied,
    Unsupported,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DetectedSource {
    pub harness: &'static str,
    pub display_name: String,
    pub sessions: usize,
    pub status: SourceStatus,
}

struct Store {
    root: PathBuf,
    want: fn(&Path, &str) -> bool,
    skip: &'static [&'static str],
}

fn has_dir(path: &Path, dir: &str) -> bool {
    path.parent()
        .is_some_and(|p| p.components().any(|c| c.as_os_str() == dir))
}

fn jsonl(_: &Path, name: &str) -> bool {
    name.ends_with(".jsonl")
}

fn store(harness: &str, home: &Path, env: &BTreeMap<String, String>) -> Option<Store> {
    let dir = |key: &str, fallback: &str| {
        env.get(key)
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .map_or_else(|| home.join(fallback), PathBuf::from)
    };
    let (root, want): (PathBuf, fn(&Path, &str) -> bool) = match harness {
        "claude-code" => (dir("CLAUDE_CONFIG_DIR", ".claude").join("projects"), jsonl),
        "codex" => (dir("CODEX_HOME", ".codex").join("sessions"), jsonl),
        "antigravity" => (home.join(".gemini/antigravity-cli/brain"), |_, n| {
            n == "transcript.jsonl"
        }),
        "cursor" => (home.join(".cursor/projects"), |p, n| {
            n.ends_with(".jsonl") && has_dir(p, "agent-transcripts")
        }),
        "gemini-cli" => (home.join(".gemini/tmp"), |p, n| {
            n.starts_with("session-")
                && (n.ends_with(".json") || n.ends_with(".jsonl"))
                && has_dir(p, "chats")
        }),
        "pi" => (home.join(".pi/agent/sessions"), jsonl),
        "kimi-code" => (
            dir("KIMI_CODE_HOME", ".kimi-code").join("sessions"),
            |p, n| n == "wire.jsonl" && has_dir(p, "main"),
        ),
        "opentraces" => (home.join(".opentraces"), jsonl),
        _ => return None,
    };
    let skip: &'static [&'static str] = if harness == "claude-code" {
        &["subagents", "memory"]
    } else {
        &[]
    };
    Some(Store { root, want, skip })
}

fn walk(
    store: &Store,
    dir: &Path,
    depth: usize,
    since: SystemTime,
    seen: &mut usize,
    n: &mut usize,
) {
    if depth > 8 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if *seen >= MAX_WALK_ENTRIES || *n >= MAX_DETECT_FILES {
            return;
        }
        *seen += 1;
        // `DirEntry::file_type` / `metadata` do not follow symlinks.
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if kind.is_dir() {
            if !store.skip.contains(&name) {
                walk(store, &path, depth + 1, since, seen, n);
            }
        } else if kind.is_file()
            && (store.want)(&path, name)
            && entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|t| t >= since)
        {
            *n += 1;
        }
    }
}

fn probe(store: &Store, since: SystemTime) -> (usize, SourceStatus) {
    match fs::symlink_metadata(&store.root) {
        Ok(m) if m.is_dir() => {}
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            return (0, SourceStatus::Denied);
        }
        _ => return (0, SourceStatus::Missing),
    }
    let (mut seen, mut n) = (0, 0);
    walk(store, &store.root, 0, since, &mut seen, &mut n);
    let status = if n > 0 {
        SourceStatus::Read
    } else {
        SourceStatus::Empty
    };
    (n, status)
}

/// Metadata-only probe: names, types and modification times, never file contents.
/// OpenCode keeps sessions in SQLite, which this crate cannot count yet.
pub fn detect_local_sources(
    home: &Path,
    env: &BTreeMap<String, String>,
    since_days: u32,
    now: SystemTime,
) -> Vec<DetectedSource> {
    let since = now
        .checked_sub(Duration::from_secs(u64::from(since_days) * 86_400))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    CORE_HARNESSES
        .iter()
        .chain(EXTRA_HARNESSES.iter())
        .filter_map(|&harness| {
            let (sessions, status) = match store(harness, home, env) {
                Some(s) => probe(&s, since),
                None => (0, SourceStatus::Unsupported),
            };
            (CORE_HARNESSES.contains(&harness) || sessions > 0).then(|| DetectedSource {
                harness,
                display_name: display_harness_name(harness),
                sessions,
                status,
            })
        })
        .collect()
}

/// Arguments for the bundled helper's `scan` subcommand (`packages/bus-cli/src/commands/scan.ts`).
/// The helper always masks secrets and personal details and caps the packet.
pub fn scan_args(harnesses: &[String], since_days: u32, transcripts_only: bool) -> Vec<String> {
    let mut args = vec![
        "scan".to_owned(),
        "--memories".into(),
        "--json".into(),
        "--since".into(),
        format!("{since_days}d"),
        "--harnesses".into(),
        harnesses.join(","),
    ];
    if transcripts_only {
        args.push("--transcripts-only".into());
    }
    args
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreviewItem {
    pub id: String,
    pub title: String,
    pub source_label: String,
    pub quote: String,
    pub project: Option<String>,
    pub masked: bool,
    pub signal_indices: Vec<usize>,
    pub excerpt_count: usize,
    pub serialized_bytes: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ScanResult {
    packet: Value,
    pub items: Vec<PreviewItem>,
    pub base_envelope_bytes: usize,
    pub scanned_sessions: u64,
    pub harnesses: Vec<(String, u64)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ScanError {
    RedactionUnverified,
    NoSignals,
    Cancelled,
    Failed,
}

fn excerpt_parts(text: &str) -> usize {
    let mut rest: Vec<char> = text.chars().collect();
    let mut parts = 0;
    while rest.len() > MAX_EXCERPT_CHUNK_CHARS {
        let head = &rest[..MAX_EXCERPT_CHUNK_CHARS];
        let after = |c: char| head.iter().rposition(|&x| x == c).map_or(0, |i| i + 1);
        let mut cut = after('\n');
        if cut < 240 {
            cut = after(' ');
        }
        if cut == 0 {
            cut = MAX_EXCERPT_CHUNK_CHARS;
        }
        rest.drain(..cut);
        parts += 1;
    }
    parts + usize::from(!rest.is_empty())
}

fn title_of(text: &str, fallback: &str) -> String {
    let Some(line) = text
        .lines()
        .map(|l| l.trim_start().trim_start_matches('#').trim())
        .find(|l| !l.is_empty())
    else {
        return fallback.to_owned();
    };
    if line.chars().count() > 80 {
        format!("{}...", line.chars().take(77).collect::<String>())
    } else {
        line.to_owned()
    }
}

fn preview_items(signals: &[Value]) -> Vec<PreviewItem> {
    let mut items: Vec<PreviewItem> = Vec::new();
    let mut prev_rule_project: Option<Option<String>> = None;
    for (idx, sig) in signals.iter().enumerate() {
        let text = sig["text"].as_str().unwrap_or_default();
        let rule = sig["kind"] == "rule";
        let project = sig["project"].as_str().map(str::to_owned);
        let names = sig["harnesses"]
            .as_array()
            .map(|h| {
                h.iter()
                    .filter_map(Value::as_str)
                    .map(display_harness_name)
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default();
        let count = sig["occurrences"].as_u64().unwrap_or(1);
        let label = match (rule, names.is_empty()) {
            (true, false) => format!("{names} · Instructions"),
            (true, true) => "Instructions".into(),
            (false, false) => format!(
                "{names} · {count} {}",
                if count == 1 { "session" } else { "sessions" }
            ),
            (false, true) => "Recent conversations".into(),
        };
        let masked = text.to_ascii_uppercase().contains("[REDACTED");
        let bytes = sig.to_string().len() + 1;
        if rule
            && prev_rule_project.as_ref() == Some(&project)
            && let Some(prev) = items.last_mut()
            && prev.source_label == label
        {
            prev.quote = format!("{}\n\n{text}", prev.quote);
            prev.signal_indices.push(idx);
            prev.excerpt_count = prev.signal_indices.len();
            prev.masked |= masked;
            prev.serialized_bytes += bytes;
            continue;
        }
        prev_rule_project = rule.then(|| project.clone());
        items.push(PreviewItem {
            id: format!("sig-{idx}"),
            title: title_of(text, &label),
            source_label: label,
            quote: text.to_owned(),
            project: project
                .as_deref()
                .and_then(|p| p.split('/').rfind(|s| !s.is_empty()))
                .map(str::to_owned),
            masked,
            signal_indices: vec![idx],
            excerpt_count: excerpt_parts(text),
            serialized_bytes: bytes,
        });
    }
    items
}

/// Parses `oa-bus scan --memories --json` output. Refuses a packet that does not state that
/// masking ran.
pub fn parse_scan_output(stdout: &[u8]) -> Result<ScanResult, ScanError> {
    let packet: Value = serde_json::from_slice(stdout).map_err(|_| ScanError::Failed)?;
    if packet["version"] != 1 {
        return Err(ScanError::Failed);
    }
    if packet["redaction"]["applied"] != true {
        return Err(ScanError::RedactionUnverified);
    }
    let signals = packet["signals"].as_array().ok_or(ScanError::Failed)?;
    if signals.is_empty() {
        return Err(ScanError::NoSignals);
    }
    if signals.len() > PACKET_MAX_SIGNALS || signals.iter().any(|s| !s["text"].is_string()) {
        return Err(ScanError::Failed);
    }
    let items = preview_items(signals);
    let mut envelope = packet.clone();
    envelope["signals"] = Value::Array(Vec::new());
    let harnesses = packet["provenance"]["harnesses"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|h| {
                    Some((
                        display_harness_name(h["harness"].as_str()?),
                        h["sessions"].as_u64().unwrap_or(0),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(ScanResult {
        items,
        base_envelope_bytes: envelope.to_string().len(),
        scanned_sessions: packet["provenance"]["sessions"].as_u64().unwrap_or(0),
        harnesses,
        packet,
    })
}

// ---------------------------------------------------------------------------
// HTTP outcome classification
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DistillOutcome {
    Confirmed {
        receipt_id: Option<String>,
        pending: u64,
    },
    ProcessingUnavailable,
    /// The server may have claimed the receipt: keep it and check before sending again.
    ReceiptPending(String),
    BatchFull,
    ServerError(String),
}

const DROPPED: &str =
    "Connection dropped after upload. Check the receipt status before sending again.";
const UNCONFIRMED: &str =
    "Could not confirm the import result. Check the receipt status before sending again.";
const STATUS_UNAVAILABLE: &str = "Status unavailable. Check again later. No new request sent.";

/// Classifies `POST /api/v1/memory/proposals/distill`. Status `0` means no response.
pub fn classify_distill(status: u16, body: &[u8]) -> DistillOutcome {
    let body: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    if (200..300).contains(&status) {
        if !body.is_object() {
            return DistillOutcome::ReceiptPending(UNCONFIRMED.into());
        }
        return DistillOutcome::Confirmed {
            receipt_id: body["receiptId"]
                .as_str()
                .filter(|id| is_receipt_id(id))
                .map(str::to_owned),
            pending: body["pending"].as_u64().unwrap_or(0),
        };
    }
    let err = if body["error"].is_object() {
        &body["error"]
    } else {
        &body
    };
    let code = err["code"].as_str().unwrap_or_default();
    let reason = err["details"]["reason"].as_str().unwrap_or_default();
    let message = err["message"]
        .as_str()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(|m| m.chars().take(300).collect::<String>());
    match status {
        // A replayed failure must move on to a new key, whatever status it carries.
        _ if reason == "receipt_failed" => DistillOutcome::ServerError(
            message.unwrap_or_else(|| "Could not create suggestions right now. Try again.".into()),
        ),
        503 if code == "ai_unavailable" => DistillOutcome::ProcessingUnavailable,
        0 | 502 | 504 => DistillOutcome::ReceiptPending(DROPPED.into()),
        503 if code == "internal" || code == "cpu_limit" => {
            DistillOutcome::ReceiptPending(DROPPED.into())
        }
        409 => match reason {
            "receipt_in_flight" | "receipt_uncertain" | "idempotency_conflict" => {
                DistillOutcome::ReceiptPending(message.unwrap_or_else(|| {
                    "This import is already being processed. Check its status.".into()
                }))
            }
            "batch_full" => DistillOutcome::BatchFull,
            _ => DistillOutcome::ServerError(message.unwrap_or_else(|| {
                "Could not start this import right now. Check your pending review.".into()
            })),
        },
        s if s >= 500 => {
            DistillOutcome::ReceiptPending(message.unwrap_or_else(|| UNCONFIRMED.into()))
        }
        404 => DistillOutcome::ProcessingUnavailable,
        _ if code == "not_found" => DistillOutcome::ProcessingUnavailable,
        _ => DistillOutcome::ServerError(
            message.unwrap_or_else(|| "Could not create suggestions right now. Try again.".into()),
        ),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReceiptOutcome {
    Completed { pending: u64 },
    Failed(String),
    Pending,
    Unknown(String),
    NotFound,
    Unavailable,
}

pub fn classify_receipt(status: u16, body: &[u8]) -> ReceiptOutcome {
    if status == 404 {
        return ReceiptOutcome::NotFound;
    }
    if !(200..300).contains(&status) {
        return ReceiptOutcome::Unavailable;
    }
    let body: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let message = |fallback: &str| {
        body["errorMessage"]
            .as_str()
            .unwrap_or(fallback)
            .chars()
            .take(300)
            .collect::<String>()
    };
    match body["status"].as_str() {
        Some("completed") => ReceiptOutcome::Completed {
            pending: body["result"]["pending"].as_u64().unwrap_or(0),
        },
        Some("failed") => ReceiptOutcome::Failed(message(
            "This import failed before completing. You can start a new preview.",
        )),
        Some("pending") => ReceiptOutcome::Pending,
        Some("unknown") => ReceiptOutcome::Unknown(message(
            "The outcome of this import could not be confirmed. Check Memory before starting a new one.",
        )),
        _ => ReceiptOutcome::Unavailable,
    }
}

fn is_receipt_id(id: &str) -> bool {
    (8..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

/// Idempotency key derived from the excerpts themselves. The receipt lives in RAM only, so
/// sending the same excerpts again (also after a restart) reuses the key and the server
/// replays or refuses it instead of charging twice. `attempt` moves on only after the server
/// confirmed a failure. Excerpts that changed get a new key.
fn receipt_id_for(signals: &[Value], attempt: u32) -> String {
    let mut hash = Sha256::new();
    hash.update(attempt.to_le_bytes());
    for signal in signals {
        for key in ["kind", "text", "project"] {
            let value = signal[key].as_str().unwrap_or_default();
            hash.update((value.len() as u64).to_le_bytes());
            hash.update(value.as_bytes());
        }
    }
    let hex: String = hash.finalize()[..12]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("rec_{hex}")
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BootstrapFlags {
    pub context_bootstrap: bool,
    pub memory_distill: bool,
    pub hosted: bool,
}

/// Parses `GET /api/v1/me`. `None` means unknown (outage): keep what is already shown.
pub fn parse_desktop_flags(status: u16, body: &[u8]) -> Option<BootstrapFlags> {
    if status == 401 || status == 403 {
        return Some(BootstrapFlags::default());
    }
    if !(200..300).contains(&status) {
        return None;
    }
    let body: Value = serde_json::from_slice(body).ok()?;
    let on = |key: &str| body["flags"][key] == true;
    let context_bootstrap = on("memory.enabled")
        && on("onboarding.context_bootstrap")
        && body["canConnect"] != false
        && body["user"]["role"] != "guest"
        && body["auth"]["readOnly"] != true;
    Some(BootstrapFlags {
        context_bootstrap,
        memory_distill: context_bootstrap && on("agents.hosted_ai"),
        hosted: body["instance"]["hosted"] == true,
    })
}

/// Workspace session for one request. The token is never stored in the import state.
pub struct MemorySession {
    pub origin: String,
    pub token: SessionSecret,
}

/// One bearer request with bounded headers, body and time. Redirects are never followed.
/// Returns status `0` when there is no usable response.
pub fn authorized_request(
    session: &MemorySession,
    path: &str,
    post: Option<(&[u8], &str)>,
    timeout: Duration,
) -> (u16, Vec<u8>) {
    let client = tls_http_client(
        ClientConfig::new()
            .connect_timeout(Some(Duration::from_secs(5)))
            .header_timeout(Some(timeout))
            .timeout(Some(timeout)),
    );
    let url = format!("{}{path}", session.origin);
    let mut request = match post {
        Some((body, receipt_id)) => Request::post(&url)
            .header("Content-Type", "application/json")
            .header("Idempotency-Key", receipt_id)
            .body(body.to_vec()),
        None => Request::get(&url),
    };
    request = request
        .header(
            "Authorization",
            format!("Bearer {}", session.token.expose()),
        )
        .header("Accept", "application/json")
        .timeout(timeout);
    let Ok(response) = client.send(&request) else {
        return (0, Vec::new());
    };
    let status = response.status();
    match response.read_to_end_limited(MAX_RESPONSE_BYTES) {
        Ok(body) => (status, body),
        Err(_) if (200..300).contains(&status) => (0, Vec::new()),
        Err(_) => (status, Vec::new()),
    }
}

// ---------------------------------------------------------------------------
// Import state machine
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ImportStep {
    #[default]
    Start,
    Scan,
    Preview,
    Distill,
    Ready,
    Blocked,
    Limited,
    Nothing,
}

/// Identifies one request; a result for an older ticket is dropped.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Ticket {
    generation: u64,
    seq: u64,
}

/// One counter per kind of request, so one never invalidates another.
#[derive(Clone, Copy, Debug, Default)]
struct Sequences {
    detect: u64,
    scan: u64,
    submit: u64,
    check: u64,
}

pub struct ScanJob {
    pub ticket: Ticket,
    pub harnesses: Vec<String>,
    pub since_days: u32,
    pub transcripts_only: bool,
}

pub struct SubmitJob {
    pub ticket: Ticket,
    pub receipt_id: String,
    pub body: Vec<u8>,
}

pub struct CheckJob {
    pub ticket: Ticket,
    pub receipt_id: String,
}

#[derive(Clone, Debug)]
pub struct MemoryBootstrap {
    pub flags: BootstrapFlags,
    pub step: ImportStep,
    pub since_days: u32,
    pub transcripts_only: bool,
    pub detecting: bool,
    pub sources: Vec<DetectedSource>,
    pub selected: BTreeSet<&'static str>,
    /// `(text, is_error)`.
    pub notice: Option<(String, bool)>,
    pub scan: Option<ScanResult>,
    pub items: Vec<PreviewItem>,
    pub excluded: Vec<PreviewItem>,
    pub collapsed: BTreeSet<String>,
    pub pending_receipt: Option<String>,
    pub receipt_unknown: bool,
    pub checking: bool,
    pub active_receipt: Option<String>,
    pub ready_count: u64,
    scan_cancel: Option<Arc<BoundedRunCancel>>,
    scroll_hints: BTreeMap<String, &'static str>,
    failed_attempts: u32,
    generation: u64,
    seq: Sequences,
}

impl Default for MemoryBootstrap {
    fn default() -> Self {
        Self {
            flags: BootstrapFlags::default(),
            step: ImportStep::Start,
            since_days: 90,
            transcripts_only: true,
            detecting: false,
            sources: Vec::new(),
            selected: BTreeSet::new(),
            notice: None,
            scan: None,
            items: Vec::new(),
            excluded: Vec::new(),
            collapsed: BTreeSet::new(),
            pending_receipt: None,
            receipt_unknown: false,
            checking: false,
            active_receipt: None,
            ready_count: 0,
            scan_cancel: None,
            scroll_hints: BTreeMap::new(),
            failed_attempts: 0,
            generation: 0,
            seq: Sequences::default(),
        }
    }
}

pub fn short_receipt(id: &str) -> &str {
    if id.len() > 16 {
        id.get(..12).unwrap_or(id)
    } else {
        id
    }
}

impl MemoryBootstrap {
    /// Changes on every reset.
    pub const fn epoch(&self) -> u64 {
        self.generation
    }

    fn ticket(generation: u64, counter: &mut u64) -> Ticket {
        *counter += 1;
        Ticket {
            generation,
            seq: *counter,
        }
    }

    fn is_current(&self, ticket: Ticket, counter: u64) -> bool {
        ticket.generation == self.generation && ticket.seq == counter
    }

    /// `LongSourceDisclosure` scroll status.
    pub fn scroll_hint(&self, id: &str) -> &'static str {
        self.scroll_hints
            .get(id)
            .copied()
            .unwrap_or("Scroll to read the full text")
    }

    pub fn note_scroll(&mut self, id: &str, offset: f32, max: f32) {
        // The first layout reports offset 0; only real movement changes the hint.
        if offset <= 0.0 && !self.scroll_hints.contains_key(id) {
            return;
        }
        let hint = if max - offset < 3.0 {
            "End of source"
        } else {
            "More below"
        };
        self.scroll_hints.insert(id.to_owned(), hint);
    }

    /// Stops a running scan (quit, stop, workspace change).
    pub fn cancel_scan(&mut self) {
        if let Some(cancel) = self.scan_cancel.take() {
            cancel.cancel();
        }
    }

    fn say(&mut self, text: impl Into<String>, is_error: bool) {
        self.notice = Some((text.into(), is_error));
    }

    /// Workspace switch or token loss: stop the scan and drop excerpts, receipt and flags.
    pub fn reset(&mut self) {
        self.cancel_scan();
        *self = Self {
            generation: self.generation + 1,
            ..Self::default()
        };
    }

    pub fn begin_detect(&mut self) -> Ticket {
        self.detecting = true;
        Self::ticket(self.generation, &mut self.seq.detect)
    }

    pub fn apply_detect(&mut self, ticket: Ticket, sources: Vec<DetectedSource>) {
        if !self.is_current(ticket, self.seq.detect) {
            return;
        }
        self.detecting = false;
        self.selected = sources
            .iter()
            .filter(|s| s.sessions > 0)
            .map(|s| s.harness)
            .collect();
        self.sources = sources;
    }

    pub fn selected_sessions(&self) -> usize {
        self.sources
            .iter()
            .filter(|s| self.selected.contains(s.harness))
            .map(|s| s.sessions)
            .sum()
    }

    pub fn toggle_source(&mut self, harness: &'static str) {
        if !self.selected.remove(harness) {
            self.selected.insert(harness);
        }
    }

    pub fn begin_scan(&mut self) -> Option<ScanJob> {
        if !self.flags.context_bootstrap
            || self.step != ImportStep::Start
            || self.pending_receipt.is_some()
            || self.detecting
            || self.selected_sessions() == 0
        {
            return None;
        }
        self.notice = None;
        self.scan = None;
        self.step = ImportStep::Scan;
        Some(ScanJob {
            ticket: Self::ticket(self.generation, &mut self.seq.scan),
            harnesses: self.selected.iter().map(|h| (*h).to_owned()).collect(),
            since_days: self.since_days,
            transcripts_only: self.transcripts_only,
        })
    }

    pub fn set_scan_cancel(&mut self, cancel: BoundedRunCancel) {
        self.scan_cancel = Some(Arc::new(cancel));
    }

    pub fn apply_scan(&mut self, ticket: Ticket, result: Result<ScanResult, ScanError>) {
        if !self.is_current(ticket, self.seq.scan) {
            return;
        }
        self.scan_cancel = None;
        self.step = ImportStep::Start;
        match result {
            Ok(scan) => {
                self.items = scan.items.clone();
                self.excluded.clear();
                self.collapsed.clear();
                self.scan = Some(scan);
                self.step = ImportStep::Preview;
            }
            Err(ScanError::RedactionUnverified) => self.step = ImportStep::Blocked,
            Err(ScanError::Cancelled) => self.say("Scan stopped. Nothing sent.", false),
            Err(ScanError::NoSignals) => self.say(
                "No reusable preferences or corrections were found in the selected sessions.",
                false,
            ),
            Err(ScanError::Failed) => {
                self.say("Could not scan local conversations. Try again.", true);
            }
        }
    }

    pub fn stop_scan(&mut self) {
        self.cancel_scan();
        self.seq.scan += 1;
        self.step = ImportStep::Start;
        self.say("Scan stopped. Nothing sent.", false);
    }

    pub fn remove_excerpt(&mut self, id: &str) {
        if let Some(pos) = self.items.iter().position(|i| i.id == id) {
            self.excluded.push(self.items.remove(pos));
        }
    }

    pub fn undo_removal(&mut self) {
        if let Some(item) = self.excluded.pop() {
            self.items.push(item);
        }
    }

    pub fn back_to_start(&mut self) {
        self.notice = None;
        self.step = ImportStep::Start;
    }

    pub fn back_from_limited(&mut self) {
        self.step = if self.scan.is_some() {
            ImportStep::Preview
        } else {
            ImportStep::Start
        };
    }

    pub fn packet_bytes(&self) -> usize {
        match &self.scan {
            Some(scan) if !self.items.is_empty() => {
                scan.base_envelope_bytes
                    + self.items.iter().map(|i| i.serialized_bytes).sum::<usize>()
            }
            _ => 0,
        }
    }

    pub fn over_budget(&self) -> bool {
        self.items
            .iter()
            .map(|i| i.signal_indices.len())
            .sum::<usize>()
            > PACKET_MAX_SIGNALS
            || self.packet_bytes() > PACKET_MAX_BYTES
    }

    pub fn begin_submit(&mut self) -> Option<SubmitJob> {
        if self.step != ImportStep::Preview || self.pending_receipt.is_some() {
            return None;
        }
        if !self.flags.memory_distill {
            self.step = ImportStep::Limited;
            return None;
        }
        if self.items.is_empty() || self.over_budget() {
            return None;
        }
        let kept: BTreeSet<usize> = self
            .items
            .iter()
            .flat_map(|i| i.signal_indices.iter().copied())
            .collect();
        let mut packet = self.scan.as_ref()?.packet.clone();
        let signals = packet["signals"].as_array_mut()?;
        let mut idx = 0;
        signals.retain(|_| {
            let keep = kept.contains(&idx);
            idx += 1;
            keep
        });
        let receipt_id = receipt_id_for(packet["signals"].as_array()?, self.failed_attempts);
        let body = serde_json::to_vec(&packet).ok()?;
        if body.len() > PACKET_MAX_BYTES {
            self.say("Remove some excerpts to stay within 64 KiB.", true);
            return None;
        }
        self.notice = None;
        self.step = ImportStep::Distill;
        self.active_receipt = Some(receipt_id.clone());
        // Held from the moment of sending, as in `memory-bootstrap.ts`.
        self.pending_receipt = Some(receipt_id.clone());
        Some(SubmitJob {
            ticket: Self::ticket(self.generation, &mut self.seq.submit),
            receipt_id,
            body,
        })
    }

    fn clear_preview(&mut self) {
        self.scan = None;
        self.items.clear();
        self.excluded.clear();
    }

    fn confirmed(&mut self, receipt_id: &str, pending: u64, origin_note: bool) {
        self.pending_receipt = None;
        self.receipt_unknown = false;
        self.ready_count = pending;
        self.clear_preview();
        if origin_note {
            self.say(format!("Receipt {}", short_receipt(receipt_id)), false);
        }
        self.step = if pending > 0 {
            ImportStep::Ready
        } else {
            ImportStep::Nothing
        };
    }

    pub fn apply_distill(&mut self, ticket: Ticket, outcome: DistillOutcome) {
        if !self.is_current(ticket, self.seq.submit) {
            return;
        }
        let Some(receipt) = self.active_receipt.clone() else {
            return;
        };
        match outcome {
            DistillOutcome::Confirmed {
                receipt_id,
                pending,
            } => self.confirmed(&receipt_id.unwrap_or(receipt), pending, true),
            DistillOutcome::ProcessingUnavailable => {
                self.pending_receipt = None;
                self.step = ImportStep::Limited;
            }
            DistillOutcome::ReceiptPending(message) => {
                self.pending_receipt = Some(receipt);
                self.receipt_unknown = false;
                self.step = ImportStep::Start;
                self.say(message, true);
            }
            DistillOutcome::BatchFull => {
                self.pending_receipt = None;
                self.step = ImportStep::Start;
                self.say(
                    "Your review queue already has 15 pending suggestions. Review them before starting another import.",
                    true,
                );
            }
            DistillOutcome::ServerError(message) => {
                self.pending_receipt = None;
                self.failed_attempts += 1;
                self.step = ImportStep::Preview;
                self.say(message, true);
            }
        }
    }

    pub fn stop_waiting(&mut self) {
        if self.step != ImportStep::Distill {
            return;
        }
        self.seq.submit += 1;
        self.step = ImportStep::Start;
        self.say(
            "Stopped waiting. Already-sent excerpts cannot be recalled.",
            false,
        );
    }

    pub fn begin_check(&mut self) -> Option<CheckJob> {
        if self.checking {
            return None;
        }
        let receipt_id = self.pending_receipt.clone()?;
        if self.step != ImportStep::Start {
            return None;
        }
        self.checking = true;
        self.notice = None;
        Some(CheckJob {
            ticket: Self::ticket(self.generation, &mut self.seq.check),
            receipt_id,
        })
    }

    pub fn apply_receipt(&mut self, ticket: Ticket, outcome: ReceiptOutcome) {
        if !self.is_current(ticket, self.seq.check) {
            return;
        }
        self.checking = false;
        let Some(receipt) = self.pending_receipt.clone() else {
            return;
        };
        match outcome {
            ReceiptOutcome::Completed { pending } => self.confirmed(&receipt, pending, true),
            ReceiptOutcome::NotFound => {
                self.pending_receipt = None;
                self.say(
                    "That receipt expired or was not found. You can start a new import.",
                    true,
                );
            }
            ReceiptOutcome::Failed(message) => {
                self.failed_attempts += 1;
                self.pending_receipt = None;
                self.say(message, true);
            }
            ReceiptOutcome::Pending => {
                self.receipt_unknown = false;
                self.say(
                    format!(
                        "Receipt {} is still processing. Check again shortly.",
                        short_receipt(&receipt)
                    ),
                    false,
                );
            }
            ReceiptOutcome::Unknown(message) => {
                self.receipt_unknown = true;
                self.say(message, true);
            }
            ReceiptOutcome::Unavailable => self.say(STATUS_UNAVAILABLE, true),
        }
    }

    pub fn clear_receipt(&mut self) {
        self.pending_receipt = None;
        self.receipt_unknown = false;
        self.notice = None;
    }
}

/// Fixed sample data for the headless `--scene memory-*` visual checks. Reads nothing.
pub fn scene_import(scene: &str) -> MemoryBootstrap {
    let preview = scene.contains("preview");
    let mut m = MemoryBootstrap {
        flags: BootstrapFlags {
            context_bootstrap: true,
            memory_distill: true,
            hosted: true,
        },
        ..MemoryBootstrap::default()
    };
    let ticket = m.begin_detect();
    let source = |harness: &'static str, sessions| DetectedSource {
        harness,
        display_name: display_harness_name(harness),
        sessions,
        status: if sessions > 0 {
            SourceStatus::Read
        } else {
            SourceStatus::Missing
        },
    };
    m.apply_detect(
        ticket,
        vec![
            source("claude-code", 42),
            source("codex", 7),
            source("antigravity", 0),
            source("opencode", 0),
            source("cursor", 3),
            source("gemini-cli", 0),
        ],
    );
    if scene.contains("scanning") {
        let _ = m.begin_scan();
    }
    if scene.contains("ready") {
        m.step = ImportStep::Ready;
        m.ready_count = 6;
    }
    if preview && let Some(job) = m.begin_scan() {
        let packet = serde_json::json!({
            "version": 1,
            "redaction": { "applied": true, "count": 1 },
            "provenance": { "sessions": 52, "files": 52, "harnesses": [] },
            "signals": [
                { "kind": "rule", "text": format!("# Review rules\n{}", "Read the diff before approving, and name the run that proves it.\n".repeat(16)), "harnesses": ["claude-code"] },
                { "kind": "rule", "text": "Keep commits small and say why.", "harnesses": ["claude-code"] },
                { "kind": "preference", "text": "I prefer pnpm over npm in every repository.",
                  "project": "github.com/acme/site", "harnesses": ["claude-code"], "occurrences": 4 },
                { "kind": "correction", "text": "Never force push a shared branch. Token [REDACTED:secret] stays out of logs.",
                  "harnesses": ["codex"], "occurrences": 1 }
            ]
        });
        m.apply_scan(job.ticket, parse_scan_output(packet.to_string().as_bytes()));
    }
    m
}
