//! Single-instance lock and authenticated local IPC forwarding for `open-artifacts://` deep links.
//!
//! Security invariants (matching `bus_bridge.rs` discipline, 100% `#![forbid(unsafe_code)]`):
//! - Per-user `0o700` IPC directory + `0o600` Unix domain socket (or deterministic Windows
//!   named-pipe path `\\.\pipe\oa-desktop-<24hex>` derived from per-user `ipc-secret`).
//! - Every IPC frame is authenticated with pure-Rust RFC 2104 HMAC-SHA256 over a domain-separated
//!   canonical payload (`oa-desktop-ipc-v1:<kind>\0<url>\0<nonce>`) and verified in constant time.
//! - Replay protection via bounded FIFO `ConsumedStateRegistry` (updated ONLY after MAC verifies so
//!   unauthenticated callers can never poison the replay window).
//! - Strictly bounded frame reads (`MAX_IPC_FRAME_BYTES = 4096`, `MAX_DEEP_LINK_LEN = 2048`),
//!   strict `#[serde(deny_unknown_fields)]`, `v == 1`, and zero arbitrary command execution: ONLY
//!   `"activate"` or a validated `open-artifacts://` deep link may cross the IPC channel.
//! - Zero sleeps on shutdown: blocking `accept()` wakes immediately via self-connect on `stop()`.

use std::fmt;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::auth::ConsumedStateRegistry;
use crate::origins::DEEP_LINK_SCHEME;

pub const MAX_IPC_FRAME_BYTES: usize = 4096;
pub const MAX_DEEP_LINK_LEN: usize = 2048;
pub const IPC_SECRET_FILE: &str = "ipc-secret";
pub const IPC_SOCKET_FILE: &str = "desktop.sock";
const MAX_SECRET_FILE_BYTES: u64 = 256;
const IPC_MAC_DOMAIN: &str = "oa-desktop-ipc-v1:";
const IPC_PROTOCOL_VERSION: u32 = 1;

/// Strict allowlist of messages accepted over the local single-instance IPC channel.
/// Arbitrary commands, file paths, or non-`open-artifacts://` URLs can never be represented.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SingleInstanceMessage {
    Activate,
    OpenDeepLink(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SingleInstanceError {
    AlreadyRunning,
    InvalidDeepLink(String),
    InvalidSecret(String),
    FrameTooLarge,
    MalformedFrame(String),
    Unauthorized,
    ReplayDetected,
    Rejected(String),
    Io(String),
}

impl fmt::Display for SingleInstanceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AlreadyRunning => f.write_str("Primary desktop instance is already running"),
            Self::InvalidDeepLink(m)
            | Self::InvalidSecret(m)
            | Self::MalformedFrame(m)
            | Self::Rejected(m)
            | Self::Io(m) => f.write_str(m),
            Self::FrameTooLarge => f.write_str("IPC frame exceeded maximum allowed size"),
            Self::Unauthorized => f.write_str("IPC frame failed HMAC authentication"),
            Self::ReplayDetected => f.write_str("IPC frame nonce was already used"),
        }
    }
}

impl std::error::Error for SingleInstanceError {}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawIpcRequest {
    v: u32,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    nonce: String,
    mac: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IpcReply {
    pub v: u32,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn has_control_char(s: &str) -> bool {
    s.bytes().any(|b| b <= 0x1f || b == 0x7f)
}

fn is_lower_hex(s: &str) -> bool {
    s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn encode_hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn canonical_dir_path(path: &Path) -> PathBuf {
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = path;
    loop {
        if cur.as_os_str().is_empty() {
            return path.to_path_buf();
        }
        if let Ok(resolved) = fs::canonicalize(cur) {
            let mut out = resolved;
            for seg in rest.into_iter().rev() {
                out.push(seg);
            }
            return out;
        }
        let Some(parent) = cur.parent() else {
            return path.to_path_buf();
        };
        if parent == cur {
            return path.to_path_buf();
        }
        if let Some(name) = cur.file_name() {
            rest.push(name.to_os_string());
        }
        cur = parent;
    }
}

/// Resolves the default per-user IPC directory for single-instance lock & deep-link forwarding.
pub fn default_single_instance_dir() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("OA_DESKTOP_IPC_DIR")
        && !custom.trim().is_empty()
    {
        return Some(PathBuf::from(custom));
    }
    std::env::var_os("XDG_RUNTIME_DIR")
        .or_else(|| std::env::var_os("LOCALAPPDATA"))
        .or_else(|| std::env::var_os("HOME"))
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|base| PathBuf::from(base).join(".open-artifacts-desktop-ipc"))
}

/// Derives the deterministic Windows named-pipe endpoint `\\.\pipe\oa-desktop-<24hex>`
/// from the per-user `ipc-secret` and normalized `ipc_dir` (matching `bus_bridge.rs`).
pub fn windows_single_instance_pipe_path(ipc_dir: &Path, ipc_secret: &str) -> String {
    let canonical = canonical_dir_path(ipc_dir);
    let raw = canonical.to_string_lossy();
    let stripped = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(local) = raw.strip_prefix(r"\\?\") {
        local.to_owned()
    } else {
        raw.into_owned()
    };
    let normalized = stripped
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(ipc_secret.as_bytes());
    hasher.update([0u8]);
    hasher.update(normalized.as_bytes());
    let hex = encode_hex_lower(&hasher.finalize());
    format!(r"\\.\pipe\oa-desktop-{}", &hex[..24])
}

/// Result of inspecting command-line launch arguments for `open-artifacts://` protocol links.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ArgvLaunch {
    /// Normal launch with no protocol argument (focuses existing instance on secondary launch).
    Plain,
    /// Validated `open-artifacts://` deep link to forward/dispatch.
    DeepLink(String),
    /// Malformed or unrecognized `open-artifacts://` protocol argument; must fail closed without
    /// activating or focusing an existing instance.
    RejectedProtocol,
}

fn looks_like_protocol_arg(raw: &str) -> bool {
    let compact: String = raw
        .chars()
        .filter(|c| !c.is_whitespace() && !c.is_control())
        .collect();
    let expected = format!("{DEEP_LINK_SCHEME}://");
    compact
        .get(..expected.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(&expected))
}

/// Validates that `raw` is a safe, bounded `open-artifacts://` deep link permitted to cross
/// single-instance local IPC. Validates the raw input BEFORE trimming or URL parsing so
/// surrounding whitespace, control characters, and malformed targets always fail closed.
pub fn validate_forwardable_deep_link(
    raw: &str,
    allow_dev_http: bool,
) -> Result<String, SingleInstanceError> {
    if raw.is_empty() || raw.len() > MAX_DEEP_LINK_LEN || raw.trim() != raw || has_control_char(raw)
    {
        return Err(SingleInstanceError::InvalidDeepLink(
            "Deep link must be a bounded printable URL without surrounding whitespace".into(),
        ));
    }
    let parsed = url::Url::parse(raw)
        .map_err(|_| SingleInstanceError::InvalidDeepLink("Malformed deep link URL".into()))?;
    if !parsed.scheme().eq_ignore_ascii_case(DEEP_LINK_SCHEME) {
        return Err(SingleInstanceError::InvalidDeepLink(format!(
            "Only {DEEP_LINK_SCHEME}:// deep links may cross local IPC"
        )));
    }
    if crate::state::parse_open_artifacts_deep_link_with_options(raw, allow_dev_http).is_none() {
        return Err(SingleInstanceError::InvalidDeepLink(
            "Unrecognized or invalid open-artifacts:// deep link".into(),
        ));
    }
    Ok(raw.to_owned())
}

/// Classifies command-line launch arguments (skipping `argv[0]`), distinguishing valid
/// `open-artifacts://` deep links, malformed/rejected protocol arguments, and plain launches.
pub fn classify_launch_args<I, S>(args: I, allow_dev_http: bool) -> ArgvLaunch
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut saw_rejected_protocol = false;
    for arg in args.into_iter().skip(1) {
        let raw = arg.as_ref();
        if let Ok(valid) = validate_forwardable_deep_link(raw, allow_dev_http) {
            return ArgvLaunch::DeepLink(valid);
        }
        if looks_like_protocol_arg(raw) {
            saw_rejected_protocol = true;
        }
    }
    if saw_rejected_protocol {
        ArgvLaunch::RejectedProtocol
    } else {
        ArgvLaunch::Plain
    }
}

/// Scans command-line arguments (skipping `argv[0]`) for the first valid `open-artifacts://` link.
pub fn extract_deep_link_from_args<I, S>(args: I, allow_dev_http: bool) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    match classify_launch_args(args, allow_dev_http) {
        ArgvLaunch::DeepLink(url) => Some(url),
        ArgvLaunch::Plain | ArgvLaunch::RejectedProtocol => None,
    }
}

/// Pure-Rust RFC 2104 HMAC-SHA256 authenticating a single-instance IPC request frame.
pub fn compute_ipc_mac(ipc_secret: &str, kind: &str, url: Option<&str>, nonce: &str) -> String {
    const BLOCK_SIZE: usize = 64;
    let key_bytes = ipc_secret.as_bytes();
    let mut key_block = [0u8; BLOCK_SIZE];
    if key_bytes.len() > BLOCK_SIZE {
        let digest = Sha256::digest(key_bytes);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key_bytes.len()].copy_from_slice(key_bytes);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(IPC_MAC_DOMAIN.as_bytes());
    inner.update(kind.as_bytes());
    inner.update([0u8]);
    inner.update(url.unwrap_or("").as_bytes());
    inner.update([0u8]);
    inner.update(nonce.as_bytes());
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    encode_hex_lower(&outer.finalize())
}

/// Constant-time HMAC-SHA256 verification for a single-instance IPC frame.
pub fn verify_ipc_mac(
    ipc_secret: &str,
    kind: &str,
    url: Option<&str>,
    nonce: &str,
    mac: &str,
) -> bool {
    if ipc_secret.len() != 64
        || !is_lower_hex(ipc_secret)
        || !(32..=64).contains(&nonce.len())
        || !is_lower_hex(nonce)
        || mac.len() != 64
        || !is_lower_hex(mac)
    {
        return false;
    }
    let expected = compute_ipc_mac(ipc_secret, kind, url, nonce);
    ct_eq(expected.as_bytes(), mac.as_bytes())
}

fn ensure_private_ipc_dir(ipc_dir: &Path) -> Result<(), SingleInstanceError> {
    if let Ok(meta) = fs::symlink_metadata(ipc_dir)
        && (meta.file_type().is_symlink() || !meta.file_type().is_dir())
    {
        return Err(SingleInstanceError::Io(
            "IPC directory path must not be a symlink or file".into(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder
            .create(ipc_dir)
            .map_err(|e| SingleInstanceError::Io(format!("Failed to create IPC dir: {e}")))?;
        let post_meta = fs::symlink_metadata(ipc_dir)
            .map_err(|e| SingleInstanceError::Io(format!("Failed to verify IPC dir: {e}")))?;
        if post_meta.file_type().is_symlink() || !post_meta.file_type().is_dir() {
            return Err(SingleInstanceError::Io(
                "IPC directory path must not be a symlink or file".into(),
            ));
        }
        fs::set_permissions(ipc_dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
            SingleInstanceError::Io(format!("Failed to secure IPC dir permissions: {e}"))
        })?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(ipc_dir)
            .map_err(|e| SingleInstanceError::Io(format!("Failed to create IPC dir: {e}")))?;
        let post_meta = fs::symlink_metadata(ipc_dir)
            .map_err(|e| SingleInstanceError::Io(format!("Failed to verify IPC dir: {e}")))?;
        if post_meta.file_type().is_symlink() || !post_meta.file_type().is_dir() {
            return Err(SingleInstanceError::Io(
                "IPC directory path must not be a symlink or file".into(),
            ));
        }
    }
    Ok(())
}

/// Reads `<ipc_dir>/ipc-secret` without following symlinks and with a strict 256-byte cap.
pub fn read_ipc_secret(ipc_dir: &Path) -> Result<Option<String>, SingleInstanceError> {
    let file = canonical_dir_path(ipc_dir).join(IPC_SECRET_FILE);
    let meta = match fs::symlink_metadata(&file) {
        Ok(m) => m,
        Err(err)
            if matches!(
                err.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            return Ok(None);
        }
        Err(err) => {
            return Err(SingleInstanceError::InvalidSecret(format!(
                "Failed to stat ipc-secret: {err}"
            )));
        }
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(SingleInstanceError::InvalidSecret(
            "ipc-secret is not a regular file".into(),
        ));
    }
    if meta.len() > MAX_SECRET_FILE_BYTES {
        return Err(SingleInstanceError::InvalidSecret(
            "ipc-secret exceeds maximum allowed size".into(),
        ));
    }
    let handle = fs::File::open(&file).map_err(|e| {
        SingleInstanceError::InvalidSecret(format!("Failed to open ipc-secret: {e}"))
    })?;
    // Close the symlink_metadata -> File::open TOCTOU window in 100% safe Rust by verifying
    // the opened file descriptor's own metadata (and matching device/inode identity on Unix).
    let opened_meta = handle.metadata().map_err(|e| {
        SingleInstanceError::InvalidSecret(format!("Failed to verify opened ipc-secret: {e}"))
    })?;
    if !opened_meta.file_type().is_file() || opened_meta.len() > MAX_SECRET_FILE_BYTES {
        return Err(SingleInstanceError::InvalidSecret(
            "ipc-secret changed or exceeded maximum size during open".into(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened_meta.dev() != meta.dev() || opened_meta.ino() != meta.ino() {
            return Err(SingleInstanceError::InvalidSecret(
                "ipc-secret identity changed between stat and open".into(),
            ));
        }
    }
    let mut bytes = Vec::new();
    handle
        .take(MAX_SECRET_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| {
            SingleInstanceError::InvalidSecret(format!("Failed to read ipc-secret: {e}"))
        })?;
    if (bytes.len() as u64) > MAX_SECRET_FILE_BYTES {
        return Err(SingleInstanceError::InvalidSecret(
            "ipc-secret exceeds maximum allowed size".into(),
        ));
    }
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Ok(None);
    };
    let trimmed = text.trim();
    if trimmed.len() == 64 && is_lower_hex(trimmed) {
        Ok(Some(trimmed.to_owned()))
    } else {
        Ok(None)
    }
}

/// Ensures a per-user `0o600` 64-hex `ipc-secret` exists inside `ipc_dir` and returns it.
pub fn ensure_ipc_secret(ipc_dir: &Path) -> Result<String, SingleInstanceError> {
    ensure_private_ipc_dir(ipc_dir)?;
    if let Some(existing) = read_ipc_secret(ipc_dir)? {
        return Ok(existing);
    }
    let mut raw = [0u8; 32];
    rune_rand::fill_os_random(&mut raw).map_err(|e| {
        SingleInstanceError::InvalidSecret(format!("OS CSPRNG unavailable for ipc-secret: {e:?}"))
    })?;
    let mut suffix_raw = [0u8; 16];
    rune_rand::fill_os_random(&mut suffix_raw).map_err(|e| {
        SingleInstanceError::InvalidSecret(format!(
            "OS CSPRNG unavailable for ipc-secret tempfile: {e:?}"
        ))
    })?;
    let secret = encode_hex_lower(&raw);
    let tmp_suffix = encode_hex_lower(&suffix_raw);
    let target = canonical_dir_path(ipc_dir).join(IPC_SECRET_FILE);
    let tmp = target.with_extension(format!("secret.{tmp_suffix}.tmp"));
    let mut opts = fs::OpenOptions::new();
    // Exclusive creation (`O_CREAT | O_EXCL`) refuses pre-planted symlinks or collisions.
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&tmp)
        .map_err(|e| SingleInstanceError::Io(format!("Failed to create ipc-secret: {e}")))?;
    file.write_all(format!("{secret}\n").as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|e| {
            let _ = fs::remove_file(&tmp);
            SingleInstanceError::Io(format!("Failed to write ipc-secret: {e}"))
        })?;
    drop(file);
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        SingleInstanceError::Io(format!("Failed to install ipc-secret: {e}"))
    })?;
    Ok(secret)
}

/// Encodes an authenticated JSON-line IPC request frame for `message`.
pub fn encode_authenticated_request(
    message: &SingleInstanceMessage,
    ipc_secret: &str,
    nonce: &str,
    allow_dev_http: bool,
) -> Result<String, SingleInstanceError> {
    if ipc_secret.len() != 64
        || !is_lower_hex(ipc_secret)
        || !(32..=64).contains(&nonce.len())
        || !is_lower_hex(nonce)
    {
        return Err(SingleInstanceError::InvalidSecret(
            "IPC secret and nonce must be lowercase hex".into(),
        ));
    }
    let (kind, url) = match message {
        SingleInstanceMessage::Activate => ("activate".to_owned(), None),
        SingleInstanceMessage::OpenDeepLink(raw) => {
            let validated = validate_forwardable_deep_link(raw, allow_dev_http)?;
            ("open-url".to_owned(), Some(validated))
        }
    };
    let mac = compute_ipc_mac(ipc_secret, &kind, url.as_deref(), nonce);
    let req = RawIpcRequest {
        v: IPC_PROTOCOL_VERSION,
        kind,
        url,
        nonce: nonce.to_owned(),
        mac,
    };
    let mut line = serde_json::to_string(&req)
        .map_err(|e| SingleInstanceError::MalformedFrame(e.to_string()))?;
    line.push('\n');
    if line.len() > MAX_IPC_FRAME_BYTES {
        return Err(SingleInstanceError::FrameTooLarge);
    }
    Ok(line)
}

/// Parses, authenticates, replay-checks, and validates one inbound single-instance IPC line.
pub fn parse_and_authenticate_ipc_line(
    line: &str,
    ipc_secret: &str,
    allow_dev_http: bool,
    seen_nonces: &mut ConsumedStateRegistry,
) -> Result<SingleInstanceMessage, SingleInstanceError> {
    if line.len() > MAX_IPC_FRAME_BYTES || !line.ends_with('\n') {
        return Err(SingleInstanceError::FrameTooLarge);
    }
    let req: RawIpcRequest = serde_json::from_str(line.trim())
        .map_err(|e| SingleInstanceError::MalformedFrame(format!("Invalid IPC JSON: {e}")))?;
    if req.v != IPC_PROTOCOL_VERSION {
        return Err(SingleInstanceError::MalformedFrame(
            "Unsupported IPC protocol version".into(),
        ));
    }
    // Verify HMAC BEFORE touching replay state so forged requests never poison the FIFO table.
    if !verify_ipc_mac(
        ipc_secret,
        &req.kind,
        req.url.as_deref(),
        &req.nonce,
        &req.mac,
    ) {
        return Err(SingleInstanceError::Unauthorized);
    }
    if seen_nonces.contains(&req.nonce) {
        return Err(SingleInstanceError::ReplayDetected);
    }
    seen_nonces.mark_consumed(&req.nonce);

    match req.kind.as_str() {
        "activate" => {
            if req.url.is_some() {
                return Err(SingleInstanceError::MalformedFrame(
                    "activate frame must not carry a url".into(),
                ));
            }
            Ok(SingleInstanceMessage::Activate)
        }
        "open-url" => {
            let Some(raw_url) = req.url.as_deref() else {
                return Err(SingleInstanceError::InvalidDeepLink(
                    "open-url frame missing url".into(),
                ));
            };
            let validated = validate_forwardable_deep_link(raw_url, allow_dev_http)?;
            Ok(SingleInstanceMessage::OpenDeepLink(validated))
        }
        _ => Err(SingleInstanceError::Rejected(
            "Disallowed IPC message kind".into(),
        )),
    }
}

fn write_ipc_reply<W: Write>(stream: &mut W, reply: &IpcReply) {
    if let Ok(mut json) = serde_json::to_string(reply) {
        json.push('\n');
        let _ = stream.write_all(json.as_bytes());
        let _ = stream.flush();
    }
}

/// Cross-platform bounded server handler operating on any `Read + Write` stream (live Unix
/// socket, Windows named pipe, or in-memory test transport).
pub fn handle_ipc_stream<S: Read + Write>(
    stream: &mut S,
    ipc_secret: &str,
    allow_dev_http: bool,
    seen_nonces: &mut ConsumedStateRegistry,
) -> Result<SingleInstanceMessage, SingleInstanceError> {
    let mut line = String::new();
    {
        let mut reader = BufReader::new(stream.take((MAX_IPC_FRAME_BYTES + 1) as u64));
        match reader.read_line(&mut line) {
            Ok(0) => {
                let err = SingleInstanceError::MalformedFrame("Empty IPC request".into());
                write_ipc_reply(
                    stream,
                    &IpcReply {
                        v: IPC_PROTOCOL_VERSION,
                        ok: false,
                        error: Some("empty_frame".into()),
                    },
                );
                return Err(err);
            }
            Ok(n) if n > MAX_IPC_FRAME_BYTES || !line.ends_with('\n') => {
                write_ipc_reply(
                    stream,
                    &IpcReply {
                        v: IPC_PROTOCOL_VERSION,
                        ok: false,
                        error: Some("frame_too_large".into()),
                    },
                );
                return Err(SingleInstanceError::FrameTooLarge);
            }
            Ok(_) => {}
            Err(e) => {
                return Err(SingleInstanceError::Io(format!("IPC read failed: {e}")));
            }
        }
    }

    match parse_and_authenticate_ipc_line(&line, ipc_secret, allow_dev_http, seen_nonces) {
        Ok(msg) => {
            write_ipc_reply(
                stream,
                &IpcReply {
                    v: IPC_PROTOCOL_VERSION,
                    ok: true,
                    error: None,
                },
            );
            Ok(msg)
        }
        Err(err) => {
            let code = match &err {
                SingleInstanceError::Unauthorized => "unauthorized",
                SingleInstanceError::ReplayDetected => "replayed_nonce",
                SingleInstanceError::InvalidDeepLink(_) => "rejected_url",
                SingleInstanceError::FrameTooLarge => "frame_too_large",
                _ => "invalid_request",
            };
            write_ipc_reply(
                stream,
                &IpcReply {
                    v: IPC_PROTOCOL_VERSION,
                    ok: false,
                    error: Some(code.into()),
                },
            );
            Err(err)
        }
    }
}

/// Cross-platform bounded client exchange operating on any `Read + Write` stream.
pub fn exchange_ipc_request_over_stream<S: Read + Write>(
    stream: &mut S,
    message: &SingleInstanceMessage,
    ipc_secret: &str,
    nonce: &str,
    allow_dev_http: bool,
) -> Result<IpcReply, SingleInstanceError> {
    let encoded = encode_authenticated_request(message, ipc_secret, nonce, allow_dev_http)?;
    stream
        .write_all(encoded.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|e| SingleInstanceError::Io(format!("IPC write failed: {e}")))?;

    let mut reply_line = String::new();
    let mut reader = BufReader::new(stream.take((MAX_IPC_FRAME_BYTES + 1) as u64));
    match reader.read_line(&mut reply_line) {
        Ok(0) => Err(SingleInstanceError::MalformedFrame(
            "Empty IPC reply from primary instance".into(),
        )),
        Ok(n) if n > MAX_IPC_FRAME_BYTES || !reply_line.ends_with('\n') => {
            Err(SingleInstanceError::FrameTooLarge)
        }
        Ok(_) => {
            let reply: IpcReply = serde_json::from_str(reply_line.trim()).map_err(|e| {
                SingleInstanceError::MalformedFrame(format!("Malformed IPC reply: {e}"))
            })?;
            if reply.v != IPC_PROTOCOL_VERSION {
                return Err(SingleInstanceError::MalformedFrame(
                    "Unsupported IPC reply version".into(),
                ));
            }
            if reply.ok {
                Ok(reply)
            } else {
                Err(SingleInstanceError::Rejected(
                    reply.error.unwrap_or_else(|| "rejected".into()),
                ))
            }
        }
        Err(e) => Err(SingleInstanceError::Io(format!(
            "IPC reply read failed: {e}"
        ))),
    }
}

/// Live single-instance authenticated IPC listener owned by the primary desktop process.
pub struct SingleInstanceIpcServer {
    endpoint_path: PathBuf,
    ipc_secret: String,
    stopped: Arc<AtomicBool>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl SingleInstanceIpcServer {
    pub fn start(
        ipc_dir: &Path,
        allow_dev_http: bool,
        on_message: impl Fn(SingleInstanceMessage) + Send + Sync + 'static,
    ) -> Result<Self, SingleInstanceError> {
        let ipc_secret = ensure_ipc_secret(ipc_dir)?;
        let canonical = canonical_dir_path(ipc_dir);

        #[cfg(unix)]
        {
            use std::os::unix::fs::{FileTypeExt, PermissionsExt};
            use std::os::unix::net::{UnixListener, UnixStream};

            let socket_path = canonical.join(IPC_SOCKET_FILE);
            if let Ok(meta) = fs::symlink_metadata(&socket_path) {
                if !meta.file_type().is_socket() {
                    return Err(SingleInstanceError::Io(
                        "Refusing to overwrite non-socket single-instance path".into(),
                    ));
                }
                if UnixStream::connect(&socket_path).is_ok() {
                    return Err(SingleInstanceError::AlreadyRunning);
                }
                fs::remove_file(&socket_path).map_err(|e| {
                    SingleInstanceError::Io(format!("Failed to clear stale socket: {e}"))
                })?;
            }

            let listener = UnixListener::bind(&socket_path).map_err(|e| {
                SingleInstanceError::Io(format!("Failed to bind single-instance socket: {e}"))
            })?;
            fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600)).map_err(|e| {
                let _ = fs::remove_file(&socket_path);
                SingleInstanceError::Io(format!("Failed to secure socket permissions: {e}"))
            })?;

            let stopped = Arc::new(AtomicBool::new(false));
            let worker_stopped = Arc::clone(&stopped);
            let worker_secret = ipc_secret.clone();
            let emit = Arc::new(on_message);

            let handle = std::thread::Builder::new()
                .name("oa-single-instance-ipc".into())
                .spawn(move || {
                    let mut seen_nonces = ConsumedStateRegistry::new();
                    for incoming in listener.incoming() {
                        if worker_stopped.load(Ordering::Acquire) {
                            break;
                        }
                        let Ok(mut stream) = incoming else {
                            continue;
                        };
                        if worker_stopped.load(Ordering::Acquire) {
                            break;
                        }
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                        if let Ok(msg) = handle_ipc_stream(
                            &mut stream,
                            &worker_secret,
                            allow_dev_http,
                            &mut seen_nonces,
                        ) {
                            emit(msg);
                        }
                    }
                })
                .map_err(|e| {
                    let _ = fs::remove_file(&socket_path);
                    SingleInstanceError::Io(format!("Failed to spawn IPC listener thread: {e}"))
                })?;

            Ok(Self {
                endpoint_path: socket_path,
                ipc_secret,
                stopped,
                worker: Mutex::new(Some(handle)),
            })
        }

        // Safe-std-Rust Windows note: `SingleInstanceIpcServer` prepares the per-user `ipc-secret`
        // and deterministic `\\.\pipe\oa-desktop-<24hex>` endpoint and shares the cross-platform
        // `handle_ipc_stream` / `exchange_ipc_request_over_stream` HMAC framing. Hosting a live
        // Win32 `CreateNamedPipeW` server requires OS FFI (kept outside `#![forbid(unsafe_code)]`
        // until Rune exposes a safe named-pipe server primitive).
        #[cfg(not(unix))]
        {
            let _ = (allow_dev_http, on_message);
            let pipe_path =
                PathBuf::from(windows_single_instance_pipe_path(&canonical, &ipc_secret));
            Ok(Self {
                endpoint_path: pipe_path,
                ipc_secret,
                stopped: Arc::new(AtomicBool::new(false)),
                worker: Mutex::new(None),
            })
        }
    }

    pub fn endpoint_path(&self) -> &Path {
        &self.endpoint_path
    }

    pub fn ipc_secret(&self) -> &str {
        &self.ipc_secret
    }

    pub fn stop(&self) {
        if !self.stopped.swap(true, Ordering::AcqRel) {
            #[cfg(unix)]
            {
                use std::os::unix::net::UnixStream;
                let _ = UnixStream::connect(&self.endpoint_path);
            }
        }
        if let Some(handle) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = handle.join();
        }
        #[cfg(unix)]
        {
            if let Ok(meta) = fs::symlink_metadata(&self.endpoint_path) {
                use std::os::unix::fs::FileTypeExt;
                if meta.file_type().is_socket() {
                    let _ = fs::remove_file(&self.endpoint_path);
                }
            }
        }
    }
}

impl Drop for SingleInstanceIpcServer {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Forwards an `Activate` ping or validated `open-artifacts://` deep link from a secondary launch
/// to the primary instance over the authenticated per-user IPC endpoint.
pub fn try_forward_to_primary(
    ipc_dir: &Path,
    message: &SingleInstanceMessage,
    allow_dev_http: bool,
    timeout: Duration,
) -> Result<IpcReply, SingleInstanceError> {
    if let SingleInstanceMessage::OpenDeepLink(raw) = message {
        let _ = validate_forwardable_deep_link(raw, allow_dev_http)?;
    }
    let Some(secret) = read_ipc_secret(ipc_dir)? else {
        return Err(SingleInstanceError::InvalidSecret(
            "Single-instance ipc-secret is unavailable".into(),
        ));
    };
    let mut nonce_raw = [0u8; 16];
    rune_rand::fill_os_random(&mut nonce_raw).map_err(|e| {
        SingleInstanceError::InvalidSecret(format!("OS CSPRNG unavailable for IPC nonce: {e:?}"))
    })?;
    let nonce = encode_hex_lower(&nonce_raw);

    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        use std::os::unix::net::UnixStream;

        let socket_path = canonical_dir_path(ipc_dir).join(IPC_SOCKET_FILE);
        let meta = fs::symlink_metadata(&socket_path).map_err(|e| {
            SingleInstanceError::Io(format!("Single-instance socket unavailable: {e}"))
        })?;
        if !meta.file_type().is_socket() {
            return Err(SingleInstanceError::Io(
                "Refusing non-socket single-instance endpoint".into(),
            ));
        }
        let mut stream = UnixStream::connect(&socket_path).map_err(|e| {
            SingleInstanceError::Io(format!("Could not connect to primary instance: {e}"))
        })?;
        let _ = stream.set_read_timeout(Some(timeout));
        let _ = stream.set_write_timeout(Some(timeout));
        exchange_ipc_request_over_stream(&mut stream, message, &secret, &nonce, allow_dev_http)
    }

    #[cfg(windows)]
    {
        let _ = timeout;
        let pipe_path = windows_single_instance_pipe_path(ipc_dir, &secret);
        let mut pipe = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&pipe_path)
            .map_err(|e| {
                SingleInstanceError::Io(format!("Named pipe unavailable for primary instance: {e}"))
            })?;
        exchange_ipc_request_over_stream(&mut pipe, message, &secret, &nonce, allow_dev_http)
    }

    #[cfg(not(any(unix, windows)))]
    {
        let _ = (timeout, secret, nonce);
        Err(SingleInstanceError::Io(
            "Single-instance IPC unsupported on this platform".into(),
        ))
    }
}
