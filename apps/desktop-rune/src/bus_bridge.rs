//! Bundled `oa-bus` & local-sync sidecar runtime containment, cross-platform environment
//! sanitization, live child-process supervision, and bounded Unix-domain socket / Windows
//! named-pipe `status` IPC probe compatible with `packages/bus-ipc`.
//!
//! Ported from `packages/desktop-core/src/runtime-spawn.ts`,
//! `apps/desktop/src/main/bus-supervisor.ts`, `packages/bus-ipc/src/client.ts`,
//! and `packages/bus-ipc/src/pipe-secret.ts`.

use std::collections::{BTreeMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use sha2::{Digest, Sha256};

pub const DEFAULT_MAX_RESTARTS: u32 = 5;
pub const DEFAULT_BASE_BACKOFF_MS: u64 = 1_000;
pub const DEFAULT_MAX_BACKOFF_MS: u64 = 30_000;
pub const DEFAULT_STABLE_MS: u64 = 30_000;
pub const DEFAULT_STOP_KILL_TIMEOUT_MS: u64 = 5_000;

/// Maximum allowed byte length of a single JSON-line frame from the local `oa-bus` daemon.
pub const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
pub const PIPE_SECRET_FILE: &str = "pipe-secret";
const MAX_PIPE_SECRET_FILE_BYTES: u64 = 256;
const STATUS_PROOF_DOMAIN: &str = "oa-bus-status:";
const MAX_STDERR_LINE_BYTES: usize = 4096;
const MAX_STDERR_TAIL_LINES: usize = 32;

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

const ALLOWED_MACOS_EXTRA_ENV: &[&str] = &["TMPDIR", "USER", "LOGNAME"];

const ALLOWED_WINDOWS_EXTRA_ENV: &[&str] = &[
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "SystemRoot",
    "ComSpec",
    "TEMP",
    "TMP",
    "PATHEXT",
    "WINDIR",
    "USERNAME",
    "HOMEDRIVE",
    "HOMEPATH",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BusTargetPlatform {
    Unix,
    Macos,
    Windows,
}

impl BusTargetPlatform {
    pub const fn current() -> Self {
        #[cfg(target_os = "windows")]
        {
            Self::Windows
        }
        #[cfg(target_os = "macos")]
        {
            Self::Macos
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            Self::Unix
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SidecarKind {
    OaBus,
    LocalSync,
}

impl SidecarKind {
    pub const fn label(self) -> &'static str {
        match self {
            Self::OaBus => "oa-bus",
            Self::LocalSync => "local-sync",
        }
    }
}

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

fn is_windows_absolute_str(s: &str) -> bool {
    let bytes = s.as_bytes();
    (bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/'))
        || s.starts_with("\\\\")
}

fn is_absolute_for_platform(path: &Path, platform: BusTargetPlatform) -> bool {
    let s = path.to_string_lossy();
    match platform {
        BusTargetPlatform::Windows => is_windows_absolute_str(&s),
        BusTargetPlatform::Unix | BusTargetPlatform::Macos => s.starts_with('/'),
    }
}

fn is_windows_allowed_env_key(key: &str) -> bool {
    ALLOWED_COMMON_ENV
        .iter()
        .chain(ALLOWED_WINDOWS_EXTRA_ENV.iter())
        .any(|allowed| allowed.eq_ignore_ascii_case(key))
}

/// Verifies that `rel_path` stays strictly inside `root_dir`, rejecting control characters,
/// absolute paths, parent traversal (`..`), and symlink escapes via `std::fs::canonicalize`.
pub fn verify_contained_path(
    root_dir: &Path,
    rel_path: &str,
    enforce_realpath: bool,
) -> Result<PathBuf, String> {
    verify_contained_path_for_platform(
        root_dir,
        rel_path,
        enforce_realpath,
        BusTargetPlatform::current(),
    )
}

pub fn verify_contained_path_for_platform(
    root_dir: &Path,
    rel_path: &str,
    enforce_realpath: bool,
    platform: BusTargetPlatform,
) -> Result<PathBuf, String> {
    let root_str = root_dir.to_string_lossy();
    if root_str.is_empty()
        || has_control_char(&root_str)
        || !is_absolute_for_platform(root_dir, platform)
    {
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
    for segment in rel_path.split(['/', '\\']) {
        if segment == ".." {
            return Err("Entry path escapes resourcesDir".into());
        }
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

/// Builds a strictly sanitized minimal environment for spawning the bundled `oa-bus` or
/// local-sync sidecar runtime on the current OS.
pub fn sanitize_bus_env(
    parent_env: &BTreeMap<String, String>,
    bus_home: &Path,
) -> Result<BTreeMap<String, String>, String> {
    sanitize_bus_env_for_platform(parent_env, bus_home, BusTargetPlatform::current())
}

/// Platform-explicit environment sanitizer so Windows case-insensitive allowlist matching
/// (`USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `SystemRoot`, `ComSpec`, `TEMP`, `TMP`,
/// `PATHEXT`, `WINDIR`, etc.) is verified identically on all hosts including Linux CI.
pub fn sanitize_bus_env_for_platform(
    parent_env: &BTreeMap<String, String>,
    bus_home: &Path,
    platform: BusTargetPlatform,
) -> Result<BTreeMap<String, String>, String> {
    let home_str = bus_home.to_string_lossy();
    if home_str.is_empty()
        || has_control_char(&home_str)
        || !is_absolute_for_platform(bus_home, platform)
    {
        return Err("busHome must be an absolute path".into());
    }
    let mut out = BTreeMap::new();
    out.insert("OA_BUS_HOME".into(), home_str.into_owned());

    match platform {
        BusTargetPlatform::Windows => {
            for (key, val) in parent_env {
                if !val.is_empty() && is_windows_allowed_env_key(key) {
                    out.insert(key.clone(), val.clone());
                }
            }
        }
        BusTargetPlatform::Macos => {
            for &key in ALLOWED_COMMON_ENV
                .iter()
                .chain(ALLOWED_MACOS_EXTRA_ENV.iter())
            {
                if let Some(val) = parent_env.get(key)
                    && !val.is_empty()
                {
                    out.insert(key.to_owned(), val.clone());
                }
            }
        }
        BusTargetPlatform::Unix => {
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
        }
    }

    Ok(out)
}

/// Builds a verified spawn specification for the bundled `oa-bus` or local-sync runtime.
pub fn build_bus_spawn_spec(
    exec_path: &Path,
    resources_dir: &Path,
    entry_rel_path: &str,
    bus_home: &Path,
    extra_args: &[String],
    parent_env: &BTreeMap<String, String>,
    enforce_realpath: bool,
) -> Result<BusSpawnSpec, String> {
    build_bus_spawn_spec_for_platform(
        exec_path,
        resources_dir,
        entry_rel_path,
        bus_home,
        extra_args,
        parent_env,
        enforce_realpath,
        BusTargetPlatform::current(),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_bus_spawn_spec_for_platform(
    exec_path: &Path,
    resources_dir: &Path,
    entry_rel_path: &str,
    bus_home: &Path,
    extra_args: &[String],
    parent_env: &BTreeMap<String, String>,
    enforce_realpath: bool,
    platform: BusTargetPlatform,
) -> Result<BusSpawnSpec, String> {
    let exec_str = exec_path.to_string_lossy();
    if exec_str.is_empty()
        || has_control_char(&exec_str)
        || !is_absolute_for_platform(exec_path, platform)
    {
        return Err("execPath must be an absolute path".into());
    }
    let entry = verify_contained_path_for_platform(
        resources_dir,
        entry_rel_path,
        enforce_realpath,
        platform,
    )?;
    let env = sanitize_bus_env_for_platform(parent_env, bus_home, platform)?;
    let mut args = vec![entry.to_string_lossy().into_owned()];
    args.extend(extra_args.iter().cloned());
    Ok(BusSpawnSpec {
        command: exec_path.to_path_buf(),
        args,
        env,
    })
}

/// Pure restart/backoff state machine for supervising the bundled `oa-bus` or local-sync daemon.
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

/// Configuration for supervising a live contained sidecar child process (`oa-bus` or `local-sync`).
#[derive(Clone, Debug)]
pub struct SidecarLaunchConfig {
    pub kind: SidecarKind,
    pub exec_path: PathBuf,
    pub resources_dir: PathBuf,
    pub entry_rel_path: String,
    pub bus_home: PathBuf,
    pub extra_args: Vec<String>,
    pub parent_env: BTreeMap<String, String>,
    pub enforce_realpath: bool,
    pub max_restarts: u32,
    pub base_backoff_ms: u64,
    pub max_backoff_ms: u64,
    pub stable_ms: u64,
    pub stop_kill_timeout_ms: u64,
}

impl SidecarLaunchConfig {
    pub fn new(
        kind: SidecarKind,
        exec_path: PathBuf,
        resources_dir: PathBuf,
        entry_rel_path: impl Into<String>,
        bus_home: PathBuf,
    ) -> Self {
        Self {
            kind,
            exec_path,
            resources_dir,
            entry_rel_path: entry_rel_path.into(),
            bus_home,
            extra_args: Vec::new(),
            parent_env: std::env::vars().collect(),
            enforce_realpath: true,
            max_restarts: DEFAULT_MAX_RESTARTS,
            base_backoff_ms: DEFAULT_BASE_BACKOFF_MS,
            max_backoff_ms: DEFAULT_MAX_BACKOFF_MS,
            stable_ms: DEFAULT_STABLE_MS,
            stop_kill_timeout_ms: DEFAULT_STOP_KILL_TIMEOUT_MS,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SupervisorEvent {
    Started {
        kind: SidecarKind,
        pid: u32,
        restarts: u32,
    },
    StderrLine {
        kind: SidecarKind,
        line: String,
    },
    Exited {
        kind: SidecarKind,
        code: Option<i32>,
        restart_delay_ms: Option<u64>,
    },
    LaunchFailed {
        kind: SidecarKind,
        error: String,
    },
    Stopped {
        kind: SidecarKind,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SidecarStatusSnapshot {
    pub kind: SidecarKind,
    pub state: BusRuntimeState,
    pub pid: Option<u32>,
    pub restarts: u32,
    pub last_exit_code: Option<i32>,
    pub last_error: Option<String>,
    pub stderr_tail: Vec<String>,
}

struct SharedSupervisorState {
    machine: BusSupervisorMachine,
    stderr_tail: VecDeque<String>,
}

struct StopSignal {
    stopping: Mutex<bool>,
    condvar: Condvar,
}

impl StopSignal {
    fn new() -> Self {
        Self {
            stopping: Mutex::new(false),
            condvar: Condvar::new(),
        }
    }

    fn is_stopping(&self) -> bool {
        *self.stopping.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn trigger(&self) {
        let mut guard = self.stopping.lock().unwrap_or_else(|e| e.into_inner());
        *guard = true;
        self.condvar.notify_all();
    }

    /// Waits for `duration` or until `trigger()` fires, returning `true` if stop was requested.
    fn wait_for_stop(&self, duration: Duration) -> bool {
        let guard = self.stopping.lock().unwrap_or_else(|e| e.into_inner());
        if *guard {
            return true;
        }
        let (guard, _) = self
            .condvar
            .wait_timeout_while(guard, duration, |stopping| !*stopping)
            .unwrap_or_else(|e| e.into_inner());
        *guard
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

fn sanitize_stderr_line(raw: &str) -> String {
    let trimmed = raw.trim_end_matches(['\r', '\n']);
    if trimmed.len() > MAX_STDERR_LINE_BYTES {
        return "[oversized diagnostic omitted]".into();
    }
    trimmed.chars().filter(|&c| c >= ' ' || c == '\t').collect()
}

fn send_graceful_terminate(pid: u32) {
    #[cfg(unix)]
    {
        // Child is still unreaped by this parent, so its PID cannot be recycled by the OS.
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .env_clear()
            .env("PATH", "/bin:/usr/bin")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
    }
}

enum ControlMsg {
    Stop,
    ChildExited(Option<i32>),
}

/// Live child-process supervisor for bundled `oa-bus` and `@oa/local-sync` sidecars.
///
/// Re-validates path containment and sanitized environment on every launch/restart,
/// captures bounded stderr diagnostics, drives capped exponential backoff without sleeping
/// (condvar wake-up on stop), and cleanly terminates and reaps only its owned child.
pub struct LiveSidecarSupervisor {
    kind: SidecarKind,
    shared: Arc<Mutex<SharedSupervisorState>>,
    stop_signal: Arc<StopSignal>,
    control_tx: Mutex<Option<mpsc::Sender<ControlMsg>>>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl LiveSidecarSupervisor {
    pub fn start(
        config: SidecarLaunchConfig,
        on_event: impl Fn(SupervisorEvent) + Send + Sync + 'static,
    ) -> Result<Self, String> {
        // Validate containment & sanitized environment up front so callers get immediate errors.
        let _ = build_bus_spawn_spec(
            &config.exec_path,
            &config.resources_dir,
            &config.entry_rel_path,
            &config.bus_home,
            &config.extra_args,
            &config.parent_env,
            config.enforce_realpath,
        )?;

        let kind = config.kind;
        let machine = BusSupervisorMachine {
            max_restarts: config.max_restarts,
            base_backoff_ms: config.base_backoff_ms,
            max_backoff_ms: config.max_backoff_ms,
            stable_ms: config.stable_ms,
            state: BusRuntimeState::Starting,
            ..BusSupervisorMachine::default()
        };
        let shared = Arc::new(Mutex::new(SharedSupervisorState {
            machine,
            stderr_tail: VecDeque::new(),
        }));
        let stop_signal = Arc::new(StopSignal::new());
        let (control_tx, control_rx) = mpsc::channel::<ControlMsg>();

        let worker_shared = Arc::clone(&shared);
        let worker_stop = Arc::clone(&stop_signal);
        let worker_tx = control_tx.clone();
        let emit = Arc::new(on_event);

        let handle = thread::Builder::new()
            .name(format!("oa-sidecar-{}", kind.label()))
            .spawn(move || {
                supervise_loop(
                    config,
                    worker_shared,
                    worker_stop,
                    worker_tx,
                    control_rx,
                    emit,
                );
            })
            .map_err(|e| format!("Failed to spawn sidecar supervisor thread: {e}"))?;

        Ok(Self {
            kind,
            shared,
            stop_signal,
            control_tx: Mutex::new(Some(control_tx)),
            worker: Mutex::new(Some(handle)),
        })
    }

    pub fn snapshot(&self) -> SidecarStatusSnapshot {
        let guard = self.shared.lock().unwrap_or_else(|e| e.into_inner());
        SidecarStatusSnapshot {
            kind: self.kind,
            state: guard.machine.state,
            pid: guard.machine.pid,
            restarts: guard.machine.restarts,
            last_exit_code: guard.machine.last_exit_code,
            last_error: guard.machine.last_error.clone(),
            stderr_tail: guard.stderr_tail.iter().cloned().collect(),
        }
    }

    pub fn stop(&self) {
        self.stop_signal.trigger();
        if let Some(tx) = self
            .control_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = tx.send(ControlMsg::Stop);
        }
        if let Some(handle) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = handle.join();
        }
    }
}

impl Drop for LiveSidecarSupervisor {
    fn drop(&mut self) {
        self.stop();
    }
}

fn drain_until_newline<R: BufRead>(reader: &mut R) -> std::io::Result<()> {
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            return Ok(());
        }
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            reader.consume(pos + 1);
            return Ok(());
        }
        let len = buf.len();
        reader.consume(len);
    }
}

fn spawn_stderr_collector(
    stderr: std::process::ChildStderr,
    kind: SidecarKind,
    shared: Arc<Mutex<SharedSupervisorState>>,
    emit: Arc<dyn Fn(SupervisorEvent) + Send + Sync>,
) -> JoinHandle<()> {
    thread::Builder::new()
        .name(format!("oa-sidecar-{}-stderr", kind.label()))
        .spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut raw_line = Vec::new();
            loop {
                raw_line.clear();
                let read_res = (&mut reader)
                    .take((MAX_STDERR_LINE_BYTES + 1) as u64)
                    .read_until(b'\n', &mut raw_line);
                match read_res {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let oversized = n > MAX_STDERR_LINE_BYTES && !raw_line.ends_with(b"\n");
                        if oversized && drain_until_newline(&mut reader).is_err() {
                            break;
                        }
                        let text = String::from_utf8_lossy(&raw_line);
                        let clean = sanitize_stderr_line(&text);
                        if clean.is_empty() {
                            continue;
                        }
                        {
                            let mut guard = shared.lock().unwrap_or_else(|e| e.into_inner());
                            if guard.stderr_tail.len() >= MAX_STDERR_TAIL_LINES {
                                guard.stderr_tail.pop_front();
                            }
                            guard.stderr_tail.push_back(clean.clone());
                        }
                        emit(SupervisorEvent::StderrLine { kind, line: clean });
                    }
                }
            }
        })
        .expect("spawn stderr collector thread")
}

fn supervise_loop(
    config: SidecarLaunchConfig,
    shared: Arc<Mutex<SharedSupervisorState>>,
    stop_signal: Arc<StopSignal>,
    control_tx: mpsc::Sender<ControlMsg>,
    control_rx: mpsc::Receiver<ControlMsg>,
    emit: Arc<dyn Fn(SupervisorEvent) + Send + Sync>,
) {
    let kind = config.kind;

    loop {
        if stop_signal.is_stopping() {
            break;
        }

        // Re-verify path containment & sanitized env before every launch/restart.
        let spec = match build_bus_spawn_spec(
            &config.exec_path,
            &config.resources_dir,
            &config.entry_rel_path,
            &config.bus_home,
            &config.extra_args,
            &config.parent_env,
            config.enforce_realpath,
        ) {
            Ok(spec) => spec,
            Err(err) => {
                {
                    let mut guard = shared.lock().unwrap_or_else(|e| e.into_inner());
                    guard.machine.state = BusRuntimeState::Error;
                    guard.machine.pid = None;
                    guard.machine.last_error = Some(err.clone());
                }
                emit(SupervisorEvent::LaunchFailed { kind, error: err });
                return;
            }
        };

        let mut cmd = Command::new(&spec.command);
        cmd.args(&spec.args)
            .env_clear()
            .envs(&spec.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                let msg = format!("Could not launch {}: {err}", kind.label());
                {
                    let mut guard = shared.lock().unwrap_or_else(|e| e.into_inner());
                    guard.machine.state = BusRuntimeState::Error;
                    guard.machine.pid = None;
                    guard.machine.last_error = Some(msg.clone());
                }
                emit(SupervisorEvent::LaunchFailed { kind, error: msg });
                return;
            }
        };

        let pid = child.id();
        let stdin_pipe = child.stdin.take();
        let stderr_handle = child
            .stderr
            .take()
            .map(|se| spawn_stderr_collector(se, kind, Arc::clone(&shared), Arc::clone(&emit)));

        let restarts = {
            let mut guard = shared.lock().unwrap_or_else(|e| e.into_inner());
            guard.machine.on_started(pid, now_ms());
            guard.machine.restarts
        };
        emit(SupervisorEvent::Started {
            kind,
            pid,
            restarts,
        });

        // Wait on child exit in a helper thread and notify `control_rx`, keeping zero sleeps.
        let child_slot: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(Some(child)));
        let (wait_tx, wait_rx) = mpsc::channel::<Option<i32>>();
        let waiter_tx = control_tx.clone();
        let waiter_child = Arc::clone(&child_slot);
        let waiter_handle = thread::Builder::new()
            .name(format!("oa-sidecar-{}-wait", kind.label()))
            .spawn(move || {
                // Take ownership of `Child` to perform blocking `wait()`; stop path uses PID/stdin
                // first and only falls back to hard kill via a separate killer channel if needed.
                let mut owned = waiter_child
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take();
                let code = owned
                    .as_mut()
                    .and_then(|c| c.wait().ok())
                    .and_then(|st| st.code());
                let _ = wait_tx.send(code);
                let _ = waiter_tx.send(ControlMsg::ChildExited(code));
            })
            .expect("spawn sidecar waiter thread");

        // Block until either `Stop` or `ChildExited` arrives (zero polling, zero sleeps).
        let (stop_requested, exit_code) = match control_rx.recv() {
            Ok(ControlMsg::Stop) | Err(_) => (true, None),
            Ok(ControlMsg::ChildExited(code)) => (false, code),
        };

        if stop_requested {
            // Close stdin pipe so stdin-aware sidecars exit cleanly, and send SIGTERM on Unix.
            drop(stdin_pipe);
            send_graceful_terminate(pid);
            let kill_timeout = Duration::from_millis(config.stop_kill_timeout_ms);
            if wait_rx.recv_timeout(kill_timeout).is_err() {
                force_kill_pid(pid);
                let _ = wait_rx.recv_timeout(Duration::from_secs(2));
            }
            let _ = waiter_handle.join();
            if let Some(h) = stderr_handle {
                let _ = h.join();
            }
            break;
        }

        drop(stdin_pipe);
        let _ = waiter_handle.join();
        if let Some(h) = stderr_handle {
            let _ = h.join();
        }

        if stop_signal.is_stopping() {
            break;
        }

        let delay_ms = {
            let mut guard = shared.lock().unwrap_or_else(|e| e.into_inner());
            guard.machine.on_unexpected_exit(exit_code, now_ms())
        };
        emit(SupervisorEvent::Exited {
            kind,
            code: exit_code,
            restart_delay_ms: delay_ms,
        });

        let Some(delay) = delay_ms else {
            return;
        };

        if stop_signal.wait_for_stop(Duration::from_millis(delay)) {
            break;
        }
    }

    {
        let mut guard = shared.lock().unwrap_or_else(|e| e.into_inner());
        guard.machine.on_stop();
    }
    emit(SupervisorEvent::Stopped { kind });
}

fn force_kill_pid(pid: u32) {
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-KILL", &pid.to_string()])
            .env_clear()
            .env("PATH", "/bin:/usr/bin")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Live snapshot returned by probing the local `oa-bus` daemon over Unix socket or Windows named pipe.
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
    proof: Option<String>,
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

/// Resolves the default `OA_BUS_HOME` directory (`$OA_BUS_HOME`, `~/.oa-bus`, or `%USERPROFILE%\.oa-bus`).
pub fn default_bus_home() -> Option<PathBuf> {
    if let Ok(env_home) = std::env::var("OA_BUS_HOME")
        && !env_home.trim().is_empty()
    {
        return Some(PathBuf::from(env_home));
    }
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|h| PathBuf::from(h).join(".oa-bus"))
}

pub fn default_daemon_socket_path(bus_home: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(Some(secret)) = read_pipe_secret(bus_home) {
            return PathBuf::from(windows_daemon_pipe_path(
                &bus_home.to_string_lossy(),
                &secret,
            ));
        }
        bus_home.join("bus.pipe")
    }
    #[cfg(not(windows))]
    {
        bus_home.join("bus.sock")
    }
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

fn ct_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn canonical_home_path(path: &Path) -> PathBuf {
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = path;
    loop {
        if cur.as_os_str().is_empty() {
            return path.to_path_buf();
        }
        if let Ok(resolved) = std::fs::canonicalize(cur) {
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

fn normalize_windows_home(bus_home: &str) -> String {
    let canonical = canonical_home_path(Path::new(bus_home));
    let raw = canonical.to_string_lossy();
    let stripped = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(local) = raw.strip_prefix(r"\\?\") {
        local.to_owned()
    } else {
        raw.into_owned()
    };
    stripped
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase()
}

/// Returns `true` if `path` addresses a Windows named-pipe endpoint (`\\.\pipe\*`).
pub fn is_windows_named_pipe_path(path: &Path) -> bool {
    let s = path.to_string_lossy();
    s.len() >= 9 && s[..9].eq_ignore_ascii_case(r"\\.\pipe\")
}

/// Reads `<bus_home>/pipe-secret` without following symlinks (`packages/bus-ipc/src/pipe-secret.ts`),
/// bounding the read strictly to `MAX_PIPE_SECRET_FILE_BYTES`.
pub fn read_pipe_secret(bus_home: &Path) -> Result<Option<String>, String> {
    let file = canonical_home_path(bus_home).join(PIPE_SECRET_FILE);
    let meta = match std::fs::symlink_metadata(&file) {
        Ok(m) => m,
        Err(err)
            if matches!(
                err.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            return Ok(None);
        }
        Err(err) => return Err(format!("Failed to stat pipe-secret: {err}")),
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err("pipe-secret is not a regular file".into());
    }
    if meta.len() > MAX_PIPE_SECRET_FILE_BYTES {
        return Err("pipe-secret exceeds maximum allowed size".into());
    }
    let handle =
        std::fs::File::open(&file).map_err(|e| format!("Failed to open pipe-secret: {e}"))?;
    let mut bytes = Vec::new();
    handle
        .take(MAX_PIPE_SECRET_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read pipe-secret: {e}"))?;
    if (bytes.len() as u64) > MAX_PIPE_SECRET_FILE_BYTES {
        return Err("pipe-secret exceeds maximum allowed size".into());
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

/// Derives the Windows named-pipe path `\\.\pipe\oa-bus-<24hex>` matching `packages/bus-ipc/src/pipe-secret.ts`.
pub fn windows_daemon_pipe_path(bus_home: &str, pipe_secret: &str) -> String {
    let normalized = normalize_windows_home(bus_home);
    let mut hasher = Sha256::new();
    hasher.update(pipe_secret.as_bytes());
    hasher.update([0u8]);
    hasher.update(normalized.as_bytes());
    let hex = encode_hex_lower(&hasher.finalize());
    format!(r"\\.\pipe\oa-bus-{}", &hex[..24])
}

/// Pure-Rust RFC 2104 HMAC-SHA256 used to authenticate Windows named-pipe `status` proofs (#4274).
pub fn compute_pipe_status_proof(pipe_secret: &str, nonce: &str) -> String {
    const BLOCK_SIZE: usize = 64;
    let key_bytes = pipe_secret.as_bytes();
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
    inner.update(STATUS_PROOF_DOMAIN.as_bytes());
    inner.update(nonce.as_bytes());
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    encode_hex_lower(&outer.finalize())
}

/// Constant-time verification of a daemon `status` reply's HMAC proof (`#4274`).
pub fn verify_pipe_status_proof(pipe_secret: &str, nonce: &str, proof: Option<&str>) -> bool {
    let Some(proof) = proof else {
        return false;
    };
    if pipe_secret.len() != 64
        || !is_lower_hex(pipe_secret)
        || !(32..=64).contains(&nonce.len())
        || !is_lower_hex(nonce)
        || proof.len() != 64
        || !is_lower_hex(proof)
    {
        return false;
    }
    let expected = compute_pipe_status_proof(pipe_secret, nonce);
    ct_eq_bytes(expected.as_bytes(), proof.as_bytes())
}

/// Shared bounded JSON-line `status` exchange used over both Unix domain sockets and Windows
/// named pipes. Enforces `MAX_LINE_BYTES = 4 MiB`, trailing newline, `v == Some(1)`, and optional
/// Windows named-pipe HMAC proof verification.
pub fn exchange_bus_status_over_stream<S: Read + Write>(
    stream: &mut S,
    endpoint_path: &Path,
    nonce: Option<&str>,
    expected_pipe_secret: Option<&str>,
) -> BusDaemonStatus {
    let mut result = BusDaemonStatus {
        socket_path: endpoint_path.to_path_buf(),
        ..BusDaemonStatus::default()
    };

    // Fail closed: Windows named pipes MUST authenticate with per-user `pipe-secret` + fresh nonce.
    if is_windows_named_pipe_path(endpoint_path)
        && (expected_pipe_secret.is_none() || nonce.is_none())
    {
        result.error =
            Some("Windows named-pipe status probe requires pipe-secret and nonce".into());
        return result;
    }
    if expected_pipe_secret.is_some() != nonce.is_some() {
        result.error = Some("Named-pipe status probe requires both pipe-secret and nonce".into());
        return result;
    }

    let req = match nonce {
        Some(n) => format!(
            "{{\"v\":1,\"id\":\"status\",\"type\":\"status\",\"client_version\":\"0.2.0-rune\",\"caps\":[\"pending\"],\"nonce\":\"{n}\"}}\n"
        ),
        None => "{\"v\":1,\"id\":\"status\",\"type\":\"status\",\"client_version\":\"0.2.0-rune\",\"caps\":[\"pending\"]}\n".to_owned(),
    };
    if let Err(err) = stream
        .write_all(req.as_bytes())
        .and_then(|()| stream.flush())
    {
        result.error = Some(format!("Write failed: {err}"));
        return result;
    }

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

    parse_bus_status_reply_verified(&line, endpoint_path, nonce, expected_pipe_secret)
}

/// Probes a live `oa-bus` daemon using the exact `packages/bus-ipc` JSON-line `status` request.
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

    exchange_bus_status_over_stream(&mut stream, socket_path, None, None)
}

#[cfg(windows)]
pub fn probe_local_bus_daemon(endpoint_path: &Path, timeout: Duration) -> BusDaemonStatus {
    probe_local_bus_daemon_with_secret(endpoint_path, None, timeout)
}

/// Probes a live Windows `oa-bus` named pipe with an explicit `pipe_secret`, or resolves
/// `pipe-secret` from a `bus_home` directory. Always fails closed if a `\\.\pipe\*` path is
/// supplied without a valid 64-hex `pipe_secret`.
#[cfg(windows)]
pub fn probe_local_bus_daemon_with_secret(
    endpoint_path: &Path,
    explicit_pipe_secret: Option<&str>,
    _timeout: Duration,
) -> BusDaemonStatus {
    let mut result = BusDaemonStatus {
        socket_path: endpoint_path.to_path_buf(),
        ..BusDaemonStatus::default()
    };
    let (pipe_path, pipe_secret) = if is_windows_named_pipe_path(endpoint_path) {
        let Some(secret) = explicit_pipe_secret.filter(|s| s.len() == 64 && is_lower_hex(s)) else {
            result.error =
                Some("Windows named-pipe probe requires valid pipe-secret from bus_home".into());
            return result;
        };
        (endpoint_path.to_path_buf(), secret.to_owned())
    } else {
        let secret = match explicit_pipe_secret {
            Some(s) if s.len() == 64 && is_lower_hex(s) => s.to_owned(),
            Some(_) => {
                result.error = Some("Invalid Windows oa-bus pipe-secret".into());
                return result;
            }
            None => match read_pipe_secret(endpoint_path) {
                Ok(Some(secret)) => secret,
                Ok(None) => {
                    result.error = Some("Windows oa-bus pipe-secret unavailable".into());
                    return result;
                }
                Err(err) => {
                    result.error = Some(err);
                    return result;
                }
            },
        };
        let derived = PathBuf::from(windows_daemon_pipe_path(
            &endpoint_path.to_string_lossy(),
            &secret,
        ));
        (derived, secret)
    };

    let mut raw = [0u8; 16];
    if rune_rand::fill_os_random(&mut raw).is_err() {
        result.error = Some("Could not generate challenge nonce".into());
        return result;
    }
    let nonce = encode_hex_lower(&raw);

    let mut pipe = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&pipe_path)
    {
        Ok(f) => f,
        Err(err) => {
            result.error = Some(format!("Named pipe unavailable: {err}"));
            return result;
        }
    };

    exchange_bus_status_over_stream(&mut pipe, &pipe_path, Some(&nonce), Some(&pipe_secret))
}

/// Probes the local `oa-bus` daemon for `bus_home` (Unix domain socket on Unix; authenticated
/// named pipe with `pipe-secret` HMAC proof on Windows).
pub fn probe_bus_home(bus_home: &Path, timeout: Duration) -> BusDaemonStatus {
    #[cfg(windows)]
    {
        probe_local_bus_daemon_with_secret(bus_home, None, timeout)
    }
    #[cfg(unix)]
    {
        let socket = default_daemon_socket_path(bus_home);
        probe_local_bus_daemon(&socket, timeout)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let socket = default_daemon_socket_path(bus_home);
        probe_local_bus_daemon(&socket, timeout)
    }
}

#[cfg(not(any(unix, windows)))]
pub fn probe_local_bus_daemon(socket_path: &Path, _timeout: Duration) -> BusDaemonStatus {
    BusDaemonStatus {
        socket_path: socket_path.to_path_buf(),
        error: Some("Local bus IPC probe unsupported on this platform".into()),
        ..BusDaemonStatus::default()
    }
}

pub fn parse_bus_status_reply(line: &str, socket_path: &Path) -> BusDaemonStatus {
    parse_bus_status_reply_verified(line, socket_path, None, None)
}

pub fn parse_bus_status_reply_verified(
    line: &str,
    socket_path: &Path,
    nonce: Option<&str>,
    expected_pipe_secret: Option<&str>,
) -> BusDaemonStatus {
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
    let require_proof = is_windows_named_pipe_path(socket_path)
        || expected_pipe_secret.is_some()
        || nonce.is_some();
    if require_proof {
        match (expected_pipe_secret, nonce) {
            (Some(secret), Some(challenge)) => {
                if !verify_pipe_status_proof(secret, challenge, parsed.proof.as_deref()) {
                    result.error = Some("Invalid daemon pipe status proof".into());
                    return result;
                }
            }
            _ => {
                result.error =
                    Some("Missing pipe-secret or nonce for named-pipe status proof".into());
                return result;
            }
        }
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

// ---------------------------------------------------------------------------
// Bounded one-shot helper runs (`oa-bus scan --memories`, #5643)
// ---------------------------------------------------------------------------

/// Variables the local scan reads to find non-default AI app folders.
const SCAN_ENV: &[&str] = &[
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "KIMI_CODE_HOME",
    "XDG_DATA_HOME",
];

/// Spawn spec for the Desktop-installed `oa-bus` launcher
/// (`<busHome>/runtime/desktop/{node, oa-bus.mjs}`, `bus-launcher.ts`). Nothing else is ever
/// executed: no `PATH` lookup and no user-supplied command.
pub fn installed_helper_spec(
    bus_home: &Path,
    extra_args: &[String],
    parent_env: &BTreeMap<String, String>,
) -> Result<BusSpawnSpec, String> {
    let runtime = bus_home.join("runtime");
    let dir = runtime.join("desktop");
    if !is_private_dir(&runtime) || !is_private_dir(&dir) {
        return Err("Desktop helper folder is not private".into());
    }
    let exec = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
    let regular = std::fs::symlink_metadata(&exec).is_ok_and(|m| m.file_type().is_file());
    if !regular {
        return Err("Desktop helper is not installed".into());
    }
    verify_contained_path(&dir, if cfg!(windows) { "node.exe" } else { "node" }, true)?;
    let mut spec = build_bus_spawn_spec(
        &exec,
        &dir,
        "oa-bus.mjs",
        bus_home,
        extra_args,
        parent_env,
        true,
    )?;
    for &key in SCAN_ENV {
        if let Some(value) = parent_env.get(key).filter(|v| !v.is_empty()) {
            spec.env.insert(key.to_owned(), value.clone());
        }
    }
    Ok(spec)
}

fn is_private_dir(path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o077 != 0 {
            return false;
        }
    }
    meta.file_type().is_dir()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BoundedRunError {
    Failed,
    TooLarge,
    TimedOut,
    Cancelled,
}

/// The child is shared so cancel can kill it at once. Kill and wait always go through the
/// owned `Child`, never a bare PID, so a reused PID can never be hit.
#[derive(Default)]
struct RunShared {
    cancelled: AtomicBool,
    child: Mutex<Option<Child>>,
}

impl RunShared {
    fn slot(&self) -> std::sync::MutexGuard<'_, Option<Child>> {
        self.child.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn kill(&self) {
        if let Some(mut child) = self.slot().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Cancels one bounded run, when asked or when dropped.
pub struct BoundedRunCancel {
    shared: Arc<RunShared>,
    wake: mpsc::Sender<RunMsg>,
}

impl std::fmt::Debug for BoundedRunCancel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("BoundedRunCancel")
    }
}

impl BoundedRunCancel {
    pub fn cancel(&self) {
        self.shared.cancelled.store(true, Ordering::SeqCst);
        self.shared.kill();
        let _ = self.wake.send(RunMsg::Wake);
    }
}

impl Drop for BoundedRunCancel {
    fn drop(&mut self) {
        self.cancel();
    }
}

enum RunMsg {
    Output(std::io::Result<Vec<u8>>),
    Wake,
}

pub struct BoundedRunWaiter {
    shared: Arc<RunShared>,
    tx: mpsc::Sender<RunMsg>,
    rx: mpsc::Receiver<RunMsg>,
}

pub fn bounded_run_channel() -> (BoundedRunCancel, BoundedRunWaiter) {
    let (tx, rx) = mpsc::channel();
    let shared = Arc::new(RunShared::default());
    (
        BoundedRunCancel {
            shared: Arc::clone(&shared),
            wake: tx.clone(),
        },
        BoundedRunWaiter { shared, tx, rx },
    )
}

/// How often a child that closed its output is checked for exit.
const EXIT_CHECK: Duration = Duration::from_millis(20);

/// Runs `spec` to completion, keeping at most `max_stdout` bytes. The child is killed on
/// timeout, cancel or oversized output.
pub fn run_bounded_command(
    spec: &BusSpawnSpec,
    cwd: &Path,
    max_stdout: usize,
    timeout: Duration,
    waiter: BoundedRunWaiter,
) -> Result<Vec<u8>, BoundedRunError> {
    let BoundedRunWaiter { shared, tx, rx } = waiter;
    if shared.cancelled.load(Ordering::SeqCst) {
        return Err(BoundedRunError::Cancelled);
    }
    let mut child = Command::new(&spec.command)
        .args(&spec.args)
        .env_clear()
        .envs(&spec.env)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| BoundedRunError::Failed)?;
    let stdout = child.stdout.take();
    *shared.slot() = Some(child);
    // A cancel between the first check and storing the child is caught here.
    if shared.cancelled.load(Ordering::SeqCst) {
        shared.kill();
        return Err(BoundedRunError::Cancelled);
    }
    let reader = thread::Builder::new()
        .name("oa-bus-run".into())
        .spawn(move || {
            let mut out = Vec::new();
            let read = match stdout {
                Some(s) => s.take(max_stdout as u64 + 1).read_to_end(&mut out),
                None => Err(std::io::ErrorKind::BrokenPipe.into()),
            };
            let _ = tx.send(RunMsg::Output(read.map(|_| out)));
        });
    if reader.is_err() {
        shared.kill();
        return Err(BoundedRunError::Failed);
    }

    let deadline = Instant::now() + timeout;
    let mut output: Option<Vec<u8>> = None;
    let outcome = loop {
        if shared.cancelled.load(Ordering::SeqCst) {
            break Err(BoundedRunError::Cancelled);
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break Err(BoundedRunError::TimedOut);
        }
        if output.is_some() {
            match shared.slot().as_mut().map(Child::try_wait) {
                Some(Ok(Some(status))) if status.success() => {
                    break Ok(output.take().unwrap_or_default());
                }
                Some(Ok(None)) => {}
                None => break Err(BoundedRunError::Cancelled),
                _ => break Err(BoundedRunError::Failed),
            }
        }
        let wait = if output.is_some() {
            left.min(EXIT_CHECK)
        } else {
            left
        };
        match rx.recv_timeout(wait) {
            Ok(RunMsg::Output(Ok(out))) if out.len() > max_stdout => {
                break Err(BoundedRunError::TooLarge);
            }
            Ok(RunMsg::Output(Ok(out))) => output = Some(out),
            Ok(RunMsg::Output(Err(_))) => break Err(BoundedRunError::Failed),
            Ok(RunMsg::Wake) | Err(_) => {}
        }
    };
    shared.kill();
    outcome
}

// ---------------------------------------------------------------------------
// Local stdio MCP connector relay status (#5309 / #5900). Read-only: the `oa-bus`
// daemon alone launches connectors and enforces their write policy.
// ---------------------------------------------------------------------------

pub const LOCAL_STDIO_REGISTRY_FILE: &str = "local-stdio-connectors.json";
pub const MAX_LOCAL_STDIO_REGISTRY_BYTES: u64 = 512 * 1024;
const MAX_LOCAL_STDIO_CONNECTORS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocalStdioWritePolicy {
    ReadOnly,
    AskToWrite,
    AllowWrites,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalStdioConnectorStatus {
    pub id: String,
    pub name: String,
    pub write_policy: LocalStdioWritePolicy,
    pub enabled: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum LocalStdioRelayStatus {
    /// No connector is configured for this workspace.
    #[default]
    None,
    Configured {
        connectors: Vec<LocalStdioConnectorStatus>,
        helper_running: bool,
    },
    /// The registry is unsafe, oversized or corrupt.
    Unreadable,
}

/// Only these fields are deserialized, so commands, arguments and environment values never
/// enter Desktop memory as data.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegistryEntry {
    id: String,
    name: String,
    instance_origin: String,
    #[serde(default)]
    write_policy: String,
    #[serde(default)]
    enabled: bool,
}

#[derive(Deserialize)]
struct Registry {
    version: u32,
    connectors: Vec<RegistryEntry>,
}

fn read_registry_file(path: &Path) -> Result<Option<Registry>, ()> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    if !meta.file_type().is_file() || meta.len() > MAX_LOCAL_STDIO_REGISTRY_BYTES {
        return Err(());
    }
    let file = std::fs::File::open(path).map_err(|_| ())?;
    let opened = file.metadata().map_err(|_| ())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened.dev() != meta.dev()
            || opened.ino() != meta.ino()
            || opened.nlink() != 1
            || opened.mode() & 0o077 != 0
            || path
                .parent()
                .and_then(|p| std::fs::metadata(p).ok())
                .is_none_or(|parent| parent.uid() != opened.uid())
        {
            return Err(());
        }
    }
    let mut bytes = Vec::new();
    file.take(MAX_LOCAL_STDIO_REGISTRY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if !opened.is_file() || bytes.len() as u64 > MAX_LOCAL_STDIO_REGISTRY_BYTES {
        return Err(());
    }
    let registry: Registry = serde_json::from_slice(&bytes).map_err(|_| ())?;
    if registry.version != 1 {
        return Err(());
    }
    Ok(Some(registry))
}

/// Reads the connector registry shared with `oa-bus`, scoped to one workspace origin.
pub fn read_local_stdio_registry(
    bus_home: &Path,
    instance_origin: &str,
    helper_running: bool,
) -> LocalStdioRelayStatus {
    let registry = match read_registry_file(&bus_home.join(LOCAL_STDIO_REGISTRY_FILE)) {
        Ok(Some(r)) => r,
        Ok(None) => return LocalStdioRelayStatus::None,
        Err(()) => return LocalStdioRelayStatus::Unreadable,
    };
    let connectors: Vec<_> = registry
        .connectors
        .into_iter()
        .filter(|c| c.instance_origin.trim_end_matches('/') == instance_origin)
        .take(MAX_LOCAL_STDIO_CONNECTORS)
        .map(|c| LocalStdioConnectorStatus {
            id: c.id.chars().take(64).collect(),
            name: c
                .name
                .chars()
                .filter(|ch| !ch.is_control())
                .take(80)
                .collect(),
            write_policy: match c.write_policy.as_str() {
                "read_only" => LocalStdioWritePolicy::ReadOnly,
                "allow_writes" => LocalStdioWritePolicy::AllowWrites,
                _ => LocalStdioWritePolicy::AskToWrite,
            },
            enabled: c.enabled,
        })
        .collect();
    if connectors.is_empty() {
        LocalStdioRelayStatus::None
    } else {
        LocalStdioRelayStatus::Configured {
            connectors,
            helper_running,
        }
    }
}
