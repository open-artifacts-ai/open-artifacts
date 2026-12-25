//! Bundled `oa-bus` runtime containment, environment sanitization, supervisor backoff,
//! and native Unix-domain socket `status` IPC probe compatible with `packages/bus-ipc`.
//!
//! Ported from `packages/desktop-core/src/runtime-spawn.ts`,
//! `apps/desktop/src/main/bus-supervisor.ts`, and `packages/bus-ipc/src/client.ts`.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;

pub const DEFAULT_MAX_RESTARTS: u32 = 5;
pub const DEFAULT_BASE_BACKOFF_MS: u64 = 1_000;
pub const DEFAULT_MAX_BACKOFF_MS: u64 = 30_000;
pub const DEFAULT_STABLE_MS: u64 = 30_000;

const ALLOWED_COMMON_ENV: &[&str] = &[
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "TZ",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];

const ALLOWED_UNIX_EXTRA_ENV: &[&str] = &[
    "TMPDIR",
    "USER",
    "LOGNAME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BusRuntimeState {
    Stopped,
    Starting,
    Running,
    Error,
}

impl BusRuntimeState {
    pub fn pill_label(self) -> &'static str {
        match self {
            Self::Running => "Running",
            Self::Starting => "Starting helper",
            Self::Stopped => "Checking helper",
            Self::Error => "Helper offline",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BusSpawnSpec {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

fn has_control_char(s: &str) -> bool {
    s.bytes().any(|b| b <= 0x1f || b == 0x7f)
}

/// Verifies that `rel_path` stays strictly inside `root_dir`, rejecting control characters,
/// absolute paths, parent traversal (`..`), and symlink escapes via `std::fs::canonicalize`.
pub fn verify_contained_path(
    root_dir: &Path,
    rel_path: &str,
    enforce_realpath: bool,
) -> Result<PathBuf, String> {
    let root_str = root_dir.to_string_lossy();
    if root_str.is_empty() || has_control_char(&root_str) || !root_dir.is_absolute() {
        return Err("rootDir must be a valid absolute path".into());
    }
    if rel_path.is_empty() || has_control_char(rel_path) {
        return Err("Invalid relative path".into());
    }
    if rel_path.starts_with('/')
        || rel_path.starts_with('\\')
        || (rel_path.len() >= 2 && rel_path.as_bytes()[1] == b':')
    {
        return Err("Entry path must be relative to resourcesDir".into());
    }
    let rel = Path::new(rel_path);
    if rel.is_absolute() {
        return Err("Entry path must be relative to resourcesDir".into());
    }
    for comp in rel.components() {
        if matches!(
            comp,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        ) {
            return Err("Entry path escapes resourcesDir".into());
        }
    }
    let candidate = root_dir.join(rel);
    if !candidate.starts_with(root_dir) || candidate == root_dir {
        return Err("Entry path escapes resourcesDir".into());
    }
    if enforce_realpath {
        let real_root =
            std::fs::canonicalize(root_dir).map_err(|e| format!("Invalid rootDir: {e}"))?;
        let real_candidate =
            std::fs::canonicalize(&candidate).map_err(|e| format!("Invalid entry path: {e}"))?;
        if !real_candidate.starts_with(&real_root) || real_candidate == real_root {
            return Err("Entry symlink escapes resourcesDir".into());
        }
        return Ok(real_candidate);
    }
    Ok(candidate)
}

/// Builds a strictly sanitized minimal environment for spawning the bundled `oa-bus` runtime.
/// Strips Node/V8/LD/DYLD debugger and injection variables (`NODE_OPTIONS`, `LD_PRELOAD`, etc.).
pub fn sanitize_bus_env(
    parent_env: &BTreeMap<String, String>,
    bus_home: &Path,
) -> Result<BTreeMap<String, String>, String> {
    let home_str = bus_home.to_string_lossy();
    if home_str.is_empty() || has_control_char(&home_str) || !bus_home.is_absolute() {
        return Err("busHome must be an absolute path".into());
    }
    let mut out = BTreeMap::new();
    out.insert("OA_BUS_HOME".into(), home_str.into_owned());
    for &key in ALLOWED_COMMON_ENV
        .iter()
        .chain(ALLOWED_UNIX_EXTRA_ENV.iter())
    {
        if let Some(val) = parent_env.get(key)
            && !val.is_empty()
        {
            out.insert(key.to_owned(), val.clone());
        }
    }
    Ok(out)
}

/// Builds a verified spawn specification for the bundled `oa-bus` runtime (e.g. bundled Node
/// or standalone runtime binary).
pub fn build_bus_spawn_spec(
    exec_path: &Path,
    resources_dir: &Path,
    entry_rel_path: &str,
    bus_home: &Path,
    extra_args: &[String],
    parent_env: &BTreeMap<String, String>,
    enforce_realpath: bool,
) -> Result<BusSpawnSpec, String> {
    let exec_str = exec_path.to_string_lossy();
    if exec_str.is_empty() || has_control_char(&exec_str) || !exec_path.is_absolute() {
        return Err("execPath must be an absolute path".into());
    }
    let entry = verify_contained_path(resources_dir, entry_rel_path, enforce_realpath)?;
    let env = sanitize_bus_env(parent_env, bus_home)?;
    let mut args = vec![entry.to_string_lossy().into_owned()];
    args.extend(extra_args.iter().cloned());
    Ok(BusSpawnSpec {
        command: exec_path.to_path_buf(),
        args,
        env,
    })
}

/// Pure restart/backoff state machine for supervising the bundled `oa-bus` daemon.
#[derive(Clone, Debug)]
pub struct BusSupervisorMachine {
    pub state: BusRuntimeState,
    pub pid: Option<u32>,
    pub restarts: u32,
    pub started_at_ms: u64,
    pub last_exit_code: Option<i32>,
    pub last_error: Option<String>,
    pub max_restarts: u32,
    pub base_backoff_ms: u64,
    pub max_backoff_ms: u64,
    pub stable_ms: u64,
}

impl Default for BusSupervisorMachine {
    fn default() -> Self {
        Self {
            state: BusRuntimeState::Stopped,
            pid: None,
            restarts: 0,
            started_at_ms: 0,
            last_exit_code: None,
            last_error: None,
            max_restarts: DEFAULT_MAX_RESTARTS,
            base_backoff_ms: DEFAULT_BASE_BACKOFF_MS,
            max_backoff_ms: DEFAULT_MAX_BACKOFF_MS,
            stable_ms: DEFAULT_STABLE_MS,
        }
    }
}

impl BusSupervisorMachine {
    pub fn on_started(&mut self, pid: u32, now_ms: u64) {
        self.state = BusRuntimeState::Running;
        self.pid = Some(pid);
        self.started_at_ms = now_ms;
        self.last_error = None;
    }

    /// Returns `Some(delay_ms)` when a restart should be scheduled, or `None` when the
    /// restart cap was reached and the supervisor entered terminal `Error`.
    pub fn on_unexpected_exit(&mut self, exit_code: Option<i32>, now_ms: u64) -> Option<u64> {
        self.pid = None;
        self.last_exit_code = exit_code;
        if now_ms.saturating_sub(self.started_at_ms) >= self.stable_ms {
            self.restarts = 0;
        }
        if self.restarts >= self.max_restarts {
            self.state = BusRuntimeState::Error;
            self.last_error = Some("Bus restart limit reached.".into());
            return None;
        }
        let shift = self.restarts.min(16);
        let delay = self
            .base_backoff_ms
            .saturating_mul(1u64 << shift)
            .min(self.max_backoff_ms);
        self.restarts += 1;
        self.state = BusRuntimeState::Starting;
        Some(delay)
    }

    pub fn on_stop(&mut self) {
        self.state = BusRuntimeState::Stopped;
        self.pid = None;
    }
}

/// Live snapshot returned by probing the local `oa-bus` daemon over Unix socket (`packages/bus-ipc`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BusDaemonStatus {
    pub reachable: bool,
    pub pid: Option<u32>,
    pub hub_state: String,
    pub machine_label: String,
    pub machine_id: String,
    pub live_agent_count: usize,
    pub live_agents: Vec<LiveAgentInfo>,
    pub instance_lanes: Vec<BusInstanceLane>,
    pub socket_path: PathBuf,
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveAgentInfo {
    pub name: String,
    pub kind: String,
    pub namespace: String,
    pub state: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BusInstanceLane {
    pub name: String,
    pub link: String,
    pub revoked: bool,
}

/// Maximum allowed byte length of a single JSON-line frame from the local `oa-bus` daemon.
pub const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
struct RawStatusFrame {
    v: Option<u32>,
    #[serde(rename = "type")]
    frame_type: String,
    pid: Option<u32>,
    hub: Option<String>,
    label: Option<String>,
    machine_id: Option<String>,
    #[serde(default)]
    namespaces: Vec<RawNamespaceRow>,
    #[serde(default)]
    instances: Vec<RawInstanceLane>,
    message: Option<String>,
}

#[derive(Deserialize)]
struct RawNamespaceRow {
    namespace: String,
    #[serde(default)]
    agents: Vec<RawAgentRow>,
}

#[derive(Deserialize)]
struct RawAgentRow {
    name: String,
    kind: String,
    state: String,
}

#[derive(Deserialize)]
struct RawInstanceLane {
    name: String,
    #[serde(default)]
    link: String,
    #[serde(default)]
    revoked: bool,
}

/// Resolves the default `OA_BUS_HOME` directory (`$OA_BUS_HOME` or `~/.oa-bus`).
pub fn default_bus_home() -> Option<PathBuf> {
    if let Ok(env_home) = std::env::var("OA_BUS_HOME")
        && !env_home.trim().is_empty()
    {
        return Some(PathBuf::from(env_home));
    }
    std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".oa-bus"))
}

pub fn default_daemon_socket_path(bus_home: &Path) -> PathBuf {
    bus_home.join("bus.sock")
}

/// Probes a live `oa-bus` daemon using the exact `packages/bus-ipc` JSON-line `status` request
/// (`{"v":1,"id":"status","type":"status","client_version":"0.1.0-rune","caps":["pending"]}\n`).
/// Safe to run off the UI thread via `rune::task::spawn`.
#[cfg(unix)]
pub fn probe_local_bus_daemon(socket_path: &Path, timeout: Duration) -> BusDaemonStatus {
    use std::os::unix::fs::FileTypeExt;
    use std::os::unix::net::UnixStream;

    let mut result = BusDaemonStatus {
        socket_path: socket_path.to_path_buf(),
        ..BusDaemonStatus::default()
    };

    let meta = match std::fs::symlink_metadata(socket_path) {
        Ok(m) => m,
        Err(err) => {
            result.error = Some(format!("Socket unavailable: {err}"));
            return result;
        }
    };
    if !meta.file_type().is_socket() {
        result.error = Some("Refusing non-socket oa-bus path".into());
        return result;
    }

    let mut stream = match UnixStream::connect(socket_path) {
        Ok(s) => s,
        Err(err) => {
            result.error = Some(format!("Connect failed: {err}"));
            return result;
        }
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let req = "{\"v\":1,\"id\":\"status\",\"type\":\"status\",\"client_version\":\"0.1.0-rune\",\"caps\":[\"pending\"]}\n";
    if let Err(err) = stream.write_all(req.as_bytes()) {
        result.error = Some(format!("Write failed: {err}"));
        return result;
    }

    use std::io::Read;
    let mut reader = BufReader::new(stream.take((MAX_LINE_BYTES + 1) as u64));
    let mut line = String::new();
    match reader.read_line(&mut line) {
        Ok(0) => {
            result.error = Some("Empty reply from oa-bus daemon".into());
            return result;
        }
        Ok(n) if n > MAX_LINE_BYTES || !line.ends_with('\n') => {
            result.error = Some("Daemon reply exceeded max frame size or lacked newline".into());
            return result;
        }
        Ok(_) => {}
        Err(err) => {
            result.error = Some(format!("Read failed: {err}"));
            return result;
        }
    }

    parse_bus_status_reply(&line, socket_path)
}

#[cfg(not(unix))]
pub fn probe_local_bus_daemon(socket_path: &Path, _timeout: Duration) -> BusDaemonStatus {
    BusDaemonStatus {
        socket_path: socket_path.to_path_buf(),
        error: Some("Windows named-pipe probe scheduled for Phase 2".into()),
        ..BusDaemonStatus::default()
    }
}

pub fn parse_bus_status_reply(line: &str, socket_path: &Path) -> BusDaemonStatus {
    let mut result = BusDaemonStatus {
        socket_path: socket_path.to_path_buf(),
        ..BusDaemonStatus::default()
    };
    let parsed: RawStatusFrame = match serde_json::from_str(line.trim()) {
        Ok(f) => f,
        Err(err) => {
            result.error = Some(format!("Malformed daemon frame: {err}"));
            return result;
        }
    };
    if parsed.v != Some(1) {
        result.error = Some("Unsupported daemon protocol version".into());
        return result;
    }
    if parsed.frame_type == "error" {
        result.error = Some(
            parsed
                .message
                .unwrap_or_else(|| "Daemon refused status".into()),
        );
        return result;
    }
    if parsed.frame_type != "status" {
        result.error = Some(format!("Unexpected frame type: {}", parsed.frame_type));
        return result;
    }

    let mut live_agents = Vec::new();
    for ns in parsed.namespaces {
        for agent in ns.agents {
            if agent.state == "live" {
                live_agents.push(LiveAgentInfo {
                    name: agent.name,
                    kind: agent.kind,
                    namespace: ns.namespace.clone(),
                    state: agent.state,
                });
            }
        }
    }
    result.reachable = true;
    result.pid = parsed.pid;
    result.hub_state = parsed.hub.unwrap_or_else(|| "disconnected".into());
    result.machine_label = parsed.label.unwrap_or_default();
    result.machine_id = parsed.machine_id.unwrap_or_default();
    result.live_agent_count = live_agents.len();
    result.live_agents = live_agents;
    result.instance_lanes = parsed
        .instances
        .into_iter()
        .map(|row| BusInstanceLane {
            name: row.name,
            link: row.link,
            revoked: row.revoked,
        })
        .collect();
    result
}
