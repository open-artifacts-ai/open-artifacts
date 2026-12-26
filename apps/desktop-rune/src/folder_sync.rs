//! Local folder sync: the persistent folder registry, a bounded no-follow scanner and the
//! per-folder state machine.
//!
//! The path rules, denylist, extensions and limits are a port of
//! `packages/local-sync/src/safety.ts`. The registry (`synced-folders.json`) is specific to
//! this shell: Electron keeps its sync state in `local-sync.sqlite`, which is not read here.
//!
//! A folder's baseline only advances when a [`FolderUploader`] acknowledges a file, so edits
//! stay "pending" until they have really left. Scans and uploads are split into jobs
//! ([`ScanJob`], [`SyncJob`]) that own their inputs, so a worker thread can run them.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::credentials::SessionSecret;
use crate::folder_poller::Reach;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const REGISTRY_FILE_NAME: &str = "synced-folders.json";
pub const UPLOAD_UNAVAILABLE: &str =
    "Upload is not available in this build. Your files stay on this computer.";
pub const FOLDER_UNAVAILABLE: &str = "Folder unavailable on this computer";
const SCAN_INCOMPLETE: &str = "Folder is too large or partly unreadable";
const MAX_REGISTRY_BYTES: u64 = 16 * 1024 * 1024;
const MAX_FOLDERS: usize = 64;
/// The scanner's depth (`max_depth` directories and file), and the usual filesystem name cap.
const MAX_SEGMENTS: usize = 16;
const MAX_SEGMENT_BYTES: usize = 255;
const MAX_PATH_BYTES: usize = 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScanLimits {
    pub max_doc_bytes: u64,
    pub max_file_bytes: u64,
    pub max_files: usize,
    pub max_depth: usize,
    pub max_entries: usize,
    pub max_skipped: usize,
}

impl Default for ScanLimits {
    fn default() -> Self {
        Self {
            max_doc_bytes: 2 * 1024 * 1024,
            max_file_bytes: 25 * 1024 * 1024,
            max_files: 10_000,
            max_depth: 16,
            max_entries: 10_000,
            max_skipped: 500,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileKind {
    Doc,
    Html,
    Pdf,
    Docx,
    Image,
    Text,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SkipReason {
    SensitiveFile,
    HiddenDir,
    OsJunk,
    Lockfile,
    UnsupportedExt,
    Oversized,
    Symlink,
    PathTraversal,
    ReservedName,
    Hardlink,
    NonRegularFile,
}

const DENIED_DIRS: &[&str] = &[".git", ".svn", ".hg", ".ssh", ".oa-sync", "node_modules"];
const OS_JUNK_NAMES: &[&str] = &[".ds_store", "thumbs.db", "desktop.ini"];
const SENSITIVE_EXACT_NAMES: &[&str] = &[
    ".env",
    ".npmrc",
    ".netrc",
    ".pypirc",
    "credentials.json",
    "secrets.json",
    "service-account.json",
    "service_account.json",
    "google-services.json",
    "token.json",
    "tokens.json",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
];
const SENSITIVE_EXTS: &[&str] = &[
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".jks",
    ".kdbx",
    ".oa-backup",
];
const LOCKFILE_EXTS: &[&str] = &[".tmp", ".swp", ".swo", ".crdownload", ".part"];

fn is_windows_reserved(segment: &str) -> bool {
    let stem = segment.split('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4
            && (stem.starts_with("com") || stem.starts_with("lpt"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

/// Classifies a `/`-separated relative file path (`classifyLocalPath`).
pub fn classify_path(rel_path: &str) -> Result<FileKind, SkipReason> {
    if rel_path.is_empty()
        || rel_path.bytes().any(|b| b <= 0x1f || b == 0x7f)
        || rel_path.starts_with('/')
        || rel_path.contains('\\')
        || rel_path.len() > MAX_PATH_BYTES
    {
        return Err(SkipReason::PathTraversal);
    }
    let segments: Vec<&str> = rel_path.split('/').collect();
    if segments.len() > MAX_SEGMENTS || segments.iter().any(|s| s.len() > MAX_SEGMENT_BYTES) {
        return Err(SkipReason::PathTraversal);
    }
    if segments.iter().any(|s| {
        s.is_empty()
            || *s == "."
            || *s == ".."
            || s.contains(':')
            || s.ends_with('.')
            || s.ends_with(' ')
    }) {
        return Err(SkipReason::PathTraversal);
    }
    if segments.iter().any(|s| is_windows_reserved(s)) {
        return Err(SkipReason::ReservedName);
    }
    let (name, dirs) = segments.split_last().ok_or(SkipReason::PathTraversal)?;
    if dirs.iter().any(|d| is_denied_dir(d)) {
        return Err(SkipReason::HiddenDir);
    }
    let lower = name.to_lowercase();
    if OS_JUNK_NAMES.contains(&lower.as_str()) {
        return Err(SkipReason::OsJunk);
    }
    if name.starts_with("~$")
        || name.starts_with(".~lock.")
        || LOCKFILE_EXTS.iter().any(|e| lower.ends_with(e))
    {
        return Err(SkipReason::Lockfile);
    }
    if SENSITIVE_EXACT_NAMES.contains(&lower.as_str())
        || lower.starts_with(".env.")
        || lower.starts_with("client_secret")
        || lower.ends_with("-credentials.json")
        || ["id_rsa.", "id_ed25519.", "id_ecdsa.", "id_dsa."]
            .iter()
            .any(|p| lower.starts_with(p))
        || SENSITIVE_EXTS.iter().any(|e| lower.ends_with(e))
    {
        return Err(SkipReason::SensitiveFile);
    }
    if name.starts_with('.') {
        return Err(SkipReason::HiddenDir);
    }
    match lower.rsplit_once('.').map(|(_, ext)| ext) {
        Some("md" | "markdown") => Ok(FileKind::Doc),
        Some("html" | "htm") => Ok(FileKind::Html),
        Some("pdf") => Ok(FileKind::Pdf),
        Some("docx") => Ok(FileKind::Docx),
        Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "svg") => Ok(FileKind::Image),
        Some("txt" | "csv" | "json") => Ok(FileKind::Text),
        _ => Err(SkipReason::UnsupportedExt),
    }
}

fn is_denied_dir(segment: &str) -> bool {
    segment.starts_with('.') || DENIED_DIRS.contains(&segment.to_lowercase().as_str())
}

/// Matches `isConflictCopy`: `name (conflict <stamp>)[ (n)][.ext]`.
pub fn is_conflict_copy(rel_path: &str) -> bool {
    let name = rel_path.rsplit('/').next().unwrap_or(rel_path);
    let stem = match name.rsplit_once('.') {
        Some((stem, ext)) if !ext.contains(')') => stem,
        _ => name,
    };
    let lower = stem.to_lowercase();
    let Some(at) = lower.rfind(" (conflict ") else {
        return false;
    };
    let tail = &lower[at + " (conflict ".len()..];
    let Some((stamp, rest)) = tail.split_once(')') else {
        return false;
    };
    let numbered = rest
        .strip_prefix(" (")
        .and_then(|r| r.strip_suffix(')'))
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
    !stamp.is_empty() && !stamp.contains('(') && (rest.is_empty() || numbered)
}

/// The file a conflict copy stands beside: `a/b (conflict ..).md` gives `a/b.md`.
pub fn conflict_original(rel_path: &str) -> Option<String> {
    if !is_conflict_copy(rel_path) {
        return None;
    }
    // ASCII lowercasing keeps byte offsets; `is_conflict_copy` accepts any case.
    let at = rel_path.to_ascii_lowercase().rfind(" (conflict ")?;
    let tail = &rel_path[at..];
    let ext = tail
        .rfind('.')
        .filter(|dot| !tail[*dot..].contains(')'))
        .map_or("", |dot| &tail[dot..]);
    Some(format!("{}{ext}", &rel_path[..at]))
}

fn has_conflict_markers(bytes: &[u8]) -> bool {
    let line_starts = |marker: &[u8]| {
        bytes
            .split(|b| *b == b'\n')
            .any(|line| line.starts_with(marker))
    };
    line_starts(b"<<<<<<< ") && line_starts(b">>>>>>> ")
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FolderScan {
    /// Relative path to lowercase hex SHA-256 of every syncable file.
    pub files: BTreeMap<String, String>,
    pub skipped: Vec<(String, SkipReason)>,
    /// Every skipped path, so a file that became unsyncable never reads as deleted.
    pub skipped_paths: BTreeSet<String>,
    pub conflicts: BTreeSet<String>,
    /// A limit was hit or something was unreadable: the file list cannot be trusted.
    pub truncated: bool,
}

impl FolderScan {
    fn skip(&mut self, rel: String, reason: SkipReason, limits: &ScanLimits) {
        self.skipped_paths.insert(rel.clone());
        if self.skipped.len() < limits.max_skipped {
            self.skipped.push((rel, reason));
        }
    }
}

#[cfg(unix)]
fn same_file(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}

#[cfg(not(unix))]
fn same_file(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    a.len() == b.len() && a.modified().ok() == b.modified().ok()
}

#[cfg(unix)]
fn is_hard_linked(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    meta.nlink() > 1
}

#[cfg(not(unix))]
fn is_hard_linked(_: &fs::Metadata) -> bool {
    false
}

/// Reads a regular, singly linked file of at most `limit` bytes. The open refuses a symlink
/// and never blocks on a FIFO. With `root`, the path must still resolve to itself inside it,
/// so a parent directory swapped for a symlink reads nothing.
pub(crate) fn read_bounded(
    root: Option<&Path>,
    path: &Path,
    expected: &fs::Metadata,
    limit: u64,
) -> Option<Vec<u8>> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || !same_file(expected, &meta) || is_hard_linked(&meta) || meta.len() > limit
    {
        return None;
    }
    if let Some(root) = root {
        let real = fs::canonicalize(path).ok()?;
        if real != path || !real.starts_with(root) || real == root {
            return None;
        }
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= limit).then_some(bytes)
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Scans `root`, which must still be the canonical real directory it was added as.
/// Symlinks are never followed, so nothing outside `root` is ever opened.
pub fn scan_folder(root: &Path, limits: &ScanLimits) -> Result<FolderScan, String> {
    let meta = fs::symlink_metadata(root).map_err(|_| FOLDER_UNAVAILABLE.to_owned())?;
    let real = fs::canonicalize(root).map_err(|_| FOLDER_UNAVAILABLE.to_owned())?;
    if !meta.is_dir() || real != root {
        return Err(FOLDER_UNAVAILABLE.into());
    }
    let mut scan = FolderScan::default();
    let mut entries_seen = 0usize;
    let mut queue = vec![(real.clone(), String::new(), 0usize)];
    while let Some((dir, prefix, depth)) = queue.pop() {
        // A directory swapped for a symlink since it was listed must not be entered.
        if fs::canonicalize(&dir).ok().as_deref() != Some(dir.as_path()) {
            scan.truncated = true;
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            scan.truncated = true;
            continue;
        };
        for entry in entries {
            entries_seen += 1;
            if entries_seen > limits.max_entries {
                scan.truncated = true;
                return Ok(scan);
            }
            let Ok(entry) = entry else {
                scan.truncated = true;
                continue;
            };
            let Ok(name) = entry.file_name().into_string() else {
                scan.truncated = true;
                continue;
            };
            let rel = format!("{prefix}{name}");
            let path = dir.join(&name);
            let Ok(meta) = fs::symlink_metadata(&path) else {
                scan.truncated = true;
                continue;
            };
            if meta.file_type().is_symlink() {
                scan.skip(rel, SkipReason::Symlink, limits);
            } else if meta.is_dir() {
                if is_denied_dir(&name) {
                    scan.skip(rel, SkipReason::HiddenDir, limits);
                } else if depth + 1 >= limits.max_depth {
                    scan.truncated = true;
                } else {
                    queue.push((path, format!("{rel}/"), depth + 1));
                }
            } else if !meta.is_file() {
                scan.skip(rel, SkipReason::NonRegularFile, limits);
            } else {
                scan_file(&mut scan, &real, rel, &path, &meta, limits);
            }
        }
    }
    Ok(scan)
}

fn scan_file(
    scan: &mut FolderScan,
    root: &Path,
    rel: String,
    path: &Path,
    meta: &fs::Metadata,
    limits: &ScanLimits,
) {
    let kind = match classify_path(&rel) {
        Ok(kind) => kind,
        Err(reason) => return scan.skip(rel, reason, limits),
    };
    if is_conflict_copy(&rel) {
        // Conflict copies stay local, as in the Electron engine.
        scan.conflicts.insert(rel);
        return;
    }
    if is_hard_linked(meta) {
        return scan.skip(rel, SkipReason::Hardlink, limits);
    }
    let limit = if kind == FileKind::Doc {
        limits.max_doc_bytes
    } else {
        limits.max_file_bytes
    };
    if meta.len() > limit {
        return scan.skip(rel, SkipReason::Oversized, limits);
    }
    if scan.files.len() >= limits.max_files {
        scan.truncated = true;
        return;
    }
    let Some(bytes) = read_bounded(Some(root), path, meta, limit) else {
        scan.truncated = true;
        return;
    };
    if matches!(kind, FileKind::Doc | FileKind::Text | FileKind::Html)
        && has_conflict_markers(&bytes)
    {
        // Unresolved markers: keep the file local until the user fixes it.
        scan.conflicts.insert(rel);
        return;
    }
    scan.files.insert(rel, hex(&Sha256::digest(&bytes)));
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChangeSet {
    pub added: Vec<String>,
    pub modified: Vec<String>,
    pub deleted: Vec<String>,
}

impl ChangeSet {
    pub fn len(&self) -> usize {
        self.added.len() + self.modified.len() + self.deleted.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Compares a scan with the last acknowledged baseline. An incomplete scan reports no
    /// deletions, and a file that is now skipped counts as modified, not deleted.
    pub fn between(baseline: &BTreeMap<String, String>, scan: &FolderScan) -> Self {
        let mut changes = Self::default();
        for (path, hash) in &scan.files {
            match baseline.get(path) {
                None => changes.added.push(path.clone()),
                Some(old) if old != hash => changes.modified.push(path.clone()),
                Some(_) => {}
            }
        }
        for path in baseline.keys() {
            if scan.files.contains_key(path) || scan.conflicts.contains(path) {
                continue;
            }
            if scan.skipped_paths.contains(path) {
                changes.modified.push(path.clone());
            } else if !scan.truncated {
                changes.deleted.push(path.clone());
            }
        }
        changes
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FolderRecord {
    pub folder_id: String,
    pub instance_origin: String,
    pub display_name: String,
    pub root_path: PathBuf,
    pub paused: bool,
    pub last_synced_at: Option<u64>,
    pub baseline: BTreeMap<String, String>,
    /// The workspace folder this one publishes into, once created.
    #[serde(default)]
    pub remote_folder_id: Option<String>,
    /// Relative path to the page it was published as.
    #[serde(default)]
    pub remote_files: BTreeMap<String, RemoteFile>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteFile {
    pub artifact_id: String,
    pub version: u64,
    /// The directory of the multi-file page this file came from. Such files are pulled only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle: Option<String>,
    /// A live Doc: pulled only.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_doc: bool,
}

/// Whether `path` is a file under the directory `dir`.
pub(crate) fn is_inside(path: &str, dir: &str) -> bool {
    path.strip_prefix(dir)
        .is_some_and(|rest| rest.starts_with('/'))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RegistryFile {
    version: u32,
    folders: Vec<FolderRecord>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SyncState {
    Idle,
    Syncing,
    Paused,
    /// The instance could not be reached or wants a sign-in. The folder itself is fine.
    Offline,
    Error(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FolderStatus {
    pub state: SyncState,
    pub pending_changes: usize,
    pub file_count: usize,
    pub conflict_count: usize,
    pub last_synced_at: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UploadError {
    Offline,
    AuthRequired,
    Unavailable,
    Failed(String),
}

impl UploadError {
    pub fn message(&self) -> &str {
        match self {
            Self::Offline => "Offline. Your edits stay on this computer until you reconnect.",
            Self::AuthRequired => "Sign in to this instance to upload edits",
            Self::Unavailable => UPLOAD_UNAVAILABLE,
            Self::Failed(message) => message,
        }
    }
}

/// One acknowledged path. `content` is the hash that was sent, or `None` once the path no
/// longer belongs in the baseline.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ack {
    pub content: Option<String>,
    pub remote: Option<RemoteFile>,
}

/// What an upload is given and what it reports back, file by file, so a failure part way
/// keeps everything already sent.
#[derive(Default)]
pub struct UploadBatch {
    pub token: Option<SessionSecret>,
    /// Every syncable file of the scan behind the change set.
    pub scanned: BTreeMap<String, String>,
    pub acks: BTreeMap<String, Ack>,
    pub remote_folder_id: Option<String>,
    /// Paths with an unresolved conflict copy: nothing is sent or acknowledged for them.
    pub held: BTreeSet<String>,
    cancel: Arc<AtomicBool>,
    /// Set when the worker that runs this batch is shutting down.
    stop: Option<Arc<AtomicBool>>,
}

impl UploadBatch {
    pub fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
            || self
                .stop
                .as_ref()
                .is_some_and(|s| s.load(Ordering::Acquire))
    }

    pub fn ack(&mut self, path: &str, content: Option<String>, remote: Option<RemoteFile>) {
        self.acks.insert(path.to_owned(), Ack { content, remote });
    }
}

/// Sends a change set to the instance. Acknowledged files (or `Ok`, for all of them) are
/// the only thing that clears pending changes.
pub trait FolderUploader: Send + Sync {
    /// Brings web changes into the folder before the upload, acknowledging what it wrote.
    fn pull(
        &self,
        _folder: &FolderRecord,
        _scan: &FolderScan,
        _batch: &mut UploadBatch,
    ) -> Result<(), UploadError> {
        Ok(())
    }

    fn upload(
        &self,
        folder: &FolderRecord,
        changes: &ChangeSet,
        batch: &mut UploadBatch,
    ) -> Result<(), UploadError>;
}

pub struct UnavailableUploader;

impl FolderUploader for UnavailableUploader {
    fn upload(
        &self,
        _: &FolderRecord,
        _: &ChangeSet,
        _: &mut UploadBatch,
    ) -> Result<(), UploadError> {
        Err(UploadError::Unavailable)
    }
}

/// A scan to run off the UI thread.
pub struct ScanJob {
    pub folder_id: String,
    root: PathBuf,
    limits: ScanLimits,
}

pub struct ScanDone {
    pub folder_id: String,
    root: PathBuf,
    result: Result<FolderScan, String>,
}

impl ScanJob {
    pub fn run(self) -> ScanDone {
        ScanDone {
            result: scan_folder(&self.root, &self.limits),
            folder_id: self.folder_id,
            root: self.root,
        }
    }
}

/// A scan plus upload of one folder, over a snapshot of its record.
pub struct SyncJob {
    record: FolderRecord,
    limits: ScanLimits,
    batch: UploadBatch,
}

pub struct SyncDone {
    pub folder_id: String,
    root: PathBuf,
    scan: Result<FolderScan, String>,
    batch: UploadBatch,
    outcome: Result<(), UploadError>,
}

impl SyncDone {
    pub fn reach(&self) -> Reach {
        match self.outcome {
            Err(UploadError::Offline | UploadError::AuthRequired) => Reach::Unreachable,
            _ if self.batch.remote_folder_id.is_some() => Reach::Reached,
            _ => Reach::Local,
        }
    }
}

impl SyncJob {
    /// Pretends the folder was published before, so a test's first request is the pull.
    #[cfg(test)]
    pub(crate) fn set_remote_folder(&mut self, id: &str) {
        self.batch.remote_folder_id = Some(id.to_owned());
    }

    /// Also stops this job when `stop` is set.
    pub fn stop_with(&mut self, stop: Arc<AtomicBool>) {
        self.batch.stop = Some(stop);
    }

    /// Pulls, then uploads what still differs. A file changed on both sides is left as it
    /// is, with the web's copy beside it, until that copy is deleted or renamed.
    pub fn run(mut self, uploader: &dyn FolderUploader) -> SyncDone {
        let mut scan = scan_folder(&self.record.root_path, &self.limits);
        let mut outcome = Ok(());
        let mut record = self.record.clone();
        if let Ok(first) = &scan
            && !first.truncated
        {
            self.batch.scanned = first.files.clone();
            outcome = uploader.pull(&record, first, &mut self.batch);
            if !self.batch.acks.is_empty() {
                apply_acks(&mut record, first, &self.batch.acks);
                scan = scan_folder(&record.root_path, &self.limits);
            }
        }
        let reachable = !matches!(
            outcome,
            Err(UploadError::Offline | UploadError::AuthRequired)
        );
        if let Ok(scan) = &scan
            && !scan.truncated
            && reachable
        {
            let mut changes = ChangeSet::between(&record.baseline, scan);
            self.batch.held = scan
                .conflicts
                .iter()
                .filter_map(|copy| conflict_original(copy))
                .filter(|path| record.remote_files.contains_key(path))
                .collect();
            let held = &self.batch.held;
            let waiting = changes
                .added
                .iter()
                .chain(&changes.modified)
                .chain(&changes.deleted)
                .find(|path| held.contains(*path))
                .cloned();
            for list in [
                &mut changes.added,
                &mut changes.modified,
                &mut changes.deleted,
            ] {
                list.retain(|path| !held.contains(path));
            }
            // A multi-file page is pulled only: publishing one of its files would replace it.
            let roots: BTreeSet<&str> = record
                .remote_files
                .values()
                .filter_map(|remote| remote.bundle.as_deref())
                .collect();
            let mut bundled = None;
            for list in [
                &mut changes.added,
                &mut changes.modified,
                &mut changes.deleted,
            ] {
                list.retain(|path| {
                    let inside = roots.iter().any(|root| is_inside(path, root));
                    if inside {
                        bundled.get_or_insert_with(|| path.clone());
                    }
                    !inside
                });
            }
            // A live Doc takes edits only through its room: sending the file would be refused
            // after its bytes had already been uploaded.
            let is_doc = |path: &String| record.remote_files.get(path).is_some_and(|r| r.is_doc);
            let renamed: Vec<(String, String)> = changes
                .deleted
                .iter()
                .filter(|old| is_doc(old))
                .filter_map(|old| {
                    let hash = record.baseline.get(old)?;
                    let new = changes
                        .added
                        .iter()
                        .find(|new| scan.files.get(*new) == Some(hash))?;
                    Some((old.clone(), new.clone()))
                })
                .collect();
            let mut doc_edit = changes.modified.iter().find(|p| is_doc(p)).cloned();
            changes.modified.retain(|path| !is_doc(path));
            for (old, new) in renamed {
                changes.deleted.retain(|path| *path != old);
                changes.added.retain(|path| *path != new);
                doc_edit.get_or_insert(new);
            }
            if !changes.is_empty() {
                self.batch.scanned = scan.files.clone();
                let sent = uploader.upload(&record, &changes, &mut self.batch);
                outcome = outcome.and(sent);
            }
            if let Some(path) = waiting {
                outcome = outcome.and(Err(UploadError::Failed(format!(
                    "{path} changed here and on the web. The web version was saved beside it; \
                     merge them, then delete the conflict copy."
                ))));
            }
            if let Some(path) = doc_edit {
                outcome = outcome.and(Err(UploadError::Failed(format!(
                    "{path} is a live Doc. Edit it in Open Artifacts; your copy stays on this \
                     computer."
                ))));
            }
            if let Some(path) = bundled {
                outcome = outcome.and(Err(UploadError::Failed(format!(
                    "{path} is part of a multi-file page. Edit it in Open Artifacts; your \
                     changes stay on this computer."
                ))));
            }
        }
        SyncDone {
            folder_id: self.record.folder_id,
            root: self.record.root_path,
            scan,
            batch: self.batch,
            outcome,
        }
    }
}

/// Moves a record's baseline and page map for every acknowledged file.
fn apply_acks(record: &mut FolderRecord, scan: &FolderScan, acks: &BTreeMap<String, Ack>) {
    for (path, ack) in acks {
        match &ack.content {
            Some(hash) => record.baseline.insert(path.clone(), hash.clone()),
            None => record.baseline.remove(path),
        };
        match &ack.remote {
            Some(remote) => {
                record.remote_files.insert(path.clone(), remote.clone());
            }
            // A file that only became unsyncable keeps its page for when it returns.
            None if !scan.skipped_paths.contains(path) => {
                record.remote_files.remove(path);
            }
            None => {}
        }
    }
}

struct Folder {
    record: FolderRecord,
    scan: FolderScan,
    pending: usize,
    error: Option<String>,
    offline: bool,
    /// The error is about the web, not a pending edit: a clean scan does not clear it.
    error_stays: bool,
    /// Set while a sync job is out; setting the flag stops it before its next request.
    syncing: Option<Arc<AtomicBool>>,
    /// The running sync is a background poll: it shows no spinner and raises no banner.
    quiet: bool,
    /// A poll came due while a sync was running.
    again: bool,
    scanned: bool,
    scan_outstanding: bool,
    scan_again: bool,
}

impl Folder {
    fn new(record: FolderRecord) -> Self {
        Self {
            record,
            scan: FolderScan::default(),
            pending: 0,
            error: None,
            offline: false,
            error_stays: false,
            syncing: None,
            quiet: false,
            again: false,
            scanned: false,
            scan_outstanding: false,
            scan_again: false,
        }
    }

    fn cancel_upload(&self) {
        if let Some(cancel) = &self.syncing {
            cancel.store(true, Ordering::Release);
        }
    }

    fn status(&self) -> FolderStatus {
        FolderStatus {
            state: if self.record.paused {
                SyncState::Paused
            } else if let Some(error) = &self.error {
                SyncState::Error(error.clone())
            } else if (self.syncing.is_some() && (!self.quiet || self.pending > 0))
                || (self.scan_outstanding && !self.scanned)
            {
                SyncState::Syncing
            } else if self.offline {
                SyncState::Offline
            } else {
                SyncState::Idle
            },
            pending_changes: self.pending,
            file_count: self.scan.files.len(),
            conflict_count: self.scan.conflicts.len(),
            last_synced_at: self.record.last_synced_at,
        }
    }

    fn rescan(&mut self, limits: &ScanLimits) -> Option<ChangeSet> {
        let result = scan_folder(&self.record.root_path, limits);
        self.take_scan(result)
    }

    fn take_scan(&mut self, result: Result<FolderScan, String>) -> Option<ChangeSet> {
        self.scanned = true;
        match result {
            Ok(scan) => {
                let changes = ChangeSet::between(&self.record.baseline, &scan);
                self.pending = changes.len();
                if scan.truncated {
                    self.error = Some(SCAN_INCOMPLETE.to_owned());
                } else if matches!(
                    self.error.as_deref(),
                    Some(SCAN_INCOMPLETE | FOLDER_UNAVAILABLE)
                ) || (changes.is_empty() && !self.error_stays)
                {
                    // An upload failure stays visible until its edits are gone.
                    self.error = None;
                }
                self.scan = scan;
                Some(changes)
            }
            // Keep the last known pending count: an unplugged drive is not "all synced".
            Err(error) => {
                self.error = Some(error);
                None
            }
        }
    }

    /// Moves the baseline and page map for every acknowledged file.
    fn apply_batch(&mut self, batch: UploadBatch) {
        if batch.remote_folder_id.is_some() {
            self.record.remote_folder_id = batch.remote_folder_id;
        }
        apply_acks(&mut self.record, &self.scan, &batch.acks);
    }
}

#[derive(Default)]
pub struct FolderSyncEngine {
    /// `None` keeps the registry in memory (tests and headless scenes).
    path: Option<PathBuf>,
    /// Set when the file on disk could not be trusted; it is then never overwritten.
    load_error: Option<String>,
    folders: Vec<Folder>,
    pub limits: ScanLimits,
    /// Set when a worker scans: adding and relocating then leave the scan to the caller.
    pub defer_scans: bool,
}

impl FolderSyncEngine {
    pub fn in_memory() -> Self {
        Self::default()
    }

    /// Loads `<data_dir>/synced-folders.json`. Call [`Self::rescan_all`] before relying on
    /// pending counts.
    pub fn open(data_dir: &Path) -> Self {
        let path = data_dir.join(REGISTRY_FILE_NAME);
        let (folders, load_error) = match load_registry(&path) {
            Ok(records) => (records.into_iter().map(Folder::new).collect(), None),
            Err(error) => (Vec::new(), Some(error)),
        };
        Self {
            path: Some(path),
            load_error,
            folders,
            limits: ScanLimits::default(),
            defer_scans: false,
        }
    }

    pub fn load_error(&self) -> Option<&str> {
        self.load_error.as_deref()
    }

    pub fn records(&self) -> impl Iterator<Item = &FolderRecord> {
        self.folders.iter().map(|f| &f.record)
    }

    pub fn status(&self, folder_id: &str) -> Option<FolderStatus> {
        self.folders
            .iter()
            .find(|f| f.record.folder_id == folder_id)
            .map(Folder::status)
    }

    pub fn contains(&self, folder_id: &str) -> bool {
        self.status(folder_id).is_some()
    }

    pub fn add_folder(
        &mut self,
        root: &Path,
        instance_origin: &str,
        display_name: &str,
    ) -> Result<String, String> {
        if self.folders.len() >= MAX_FOLDERS {
            return Err("Too many synced folders".into());
        }
        let real = self.validate_root(root, None)?;
        let mut raw = [0u8; 16];
        rune_rand::fill_os_random(&mut raw).map_err(|e| format!("{e:?}"))?;
        let folder_id = format!("fld_{}", hex(&raw));
        let mut folder = Folder::new(FolderRecord {
            folder_id: folder_id.clone(),
            instance_origin: instance_origin.to_owned(),
            display_name: display_name.to_owned(),
            root_path: real,
            paused: false,
            last_synced_at: None,
            baseline: BTreeMap::new(),
            remote_folder_id: None,
            remote_files: BTreeMap::new(),
        });
        if !self.defer_scans {
            folder.rescan(&self.limits);
        }
        self.folders.push(folder);
        if let Err(error) = self.save() {
            self.folders.pop();
            return Err(error);
        }
        Ok(folder_id)
    }

    pub fn rescan_all(&mut self) {
        for folder in &mut self.folders {
            folder.rescan(&self.limits);
        }
    }

    pub fn rescan(&mut self, folder_id: &str) -> Option<ChangeSet> {
        let limits = self.limits;
        self.folders
            .iter_mut()
            .find(|f| f.record.folder_id == folder_id)?
            .rescan(&limits)
    }

    pub fn set_paused(&mut self, folder_id: &str, paused: bool) -> Result<(), String> {
        let index = self.index(folder_id)?;
        let previous = self.folders[index].record.paused;
        if paused {
            self.folders[index].cancel_upload();
        }
        self.folders[index].record.paused = paused;
        self.save().inspect_err(|_| {
            self.folders[index].record.paused = previous;
        })
    }

    /// Stops tracking a folder. Files on disk are never touched.
    pub fn remove(&mut self, folder_id: &str) -> Result<(), String> {
        let index = self.index(folder_id)?;
        let folder = self.folders.remove(index);
        folder.cancel_upload();
        match self.save() {
            Ok(()) => Ok(()),
            Err(error) => {
                self.folders.insert(index, folder);
                Err(error)
            }
        }
    }

    pub fn remove_for_origin(&mut self, origin: &str) -> Result<(), String> {
        let (removed, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.folders)
            .into_iter()
            .partition(|f| f.record.instance_origin == origin);
        removed.iter().for_each(Folder::cancel_upload);
        self.folders = kept;
        self.save().inspect_err(|_| self.folders.extend(removed))
    }

    /// Points a folder that moved at its new location, keeping the baseline.
    pub fn relocate(&mut self, folder_id: &str, root: &Path) -> Result<(), String> {
        let index = self.index(folder_id)?;
        let real = self.validate_root(root, Some(folder_id))?;
        let previous = std::mem::replace(&mut self.folders[index].record.root_path, real);
        if let Err(error) = self.save() {
            self.folders[index].record.root_path = previous;
            return Err(error);
        }
        self.folders[index].cancel_upload();
        if !self.defer_scans {
            let limits = self.limits;
            self.folders[index].rescan(&limits);
        }
        Ok(())
    }

    fn validate_root(&self, root: &Path, except: Option<&str>) -> Result<PathBuf, String> {
        let real = fs::canonicalize(root).map_err(|_| FOLDER_UNAVAILABLE.to_owned())?;
        if !real.is_dir() || real.parent().is_none() {
            return Err("Choose a folder, not a file or a whole disk".into());
        }
        if self.folders.iter().any(|f| {
            Some(f.record.folder_id.as_str()) != except
                && (f.record.root_path.starts_with(&real) || real.starts_with(&f.record.root_path))
        }) {
            return Err("This folder overlaps a folder that already syncs".into());
        }
        Ok(real)
    }

    /// The next scan of a folder, or `None` if one is already out (it is then repeated).
    pub fn begin_scan(&mut self, folder_id: &str) -> Option<ScanJob> {
        let limits = self.limits;
        let index = self.index(folder_id).ok()?;
        let folder = &mut self.folders[index];
        if folder.scan_outstanding {
            folder.scan_again = true;
            return None;
        }
        folder.scan_outstanding = true;
        Some(ScanJob {
            folder_id: folder_id.to_owned(),
            root: folder.record.root_path.clone(),
            limits,
        })
    }

    /// Applies a worker's scan. Returns true if another scan was asked for meanwhile.
    pub fn apply_scan(&mut self, done: ScanDone) -> bool {
        let Ok(index) = self.index(&done.folder_id) else {
            return false;
        };
        let folder = &mut self.folders[index];
        folder.scan_outstanding = false;
        let again = std::mem::take(&mut folder.scan_again);
        // A scan of the folder's old location says nothing about the new one.
        if folder.record.root_path != done.root {
            return true;
        }
        folder.take_scan(done.result);
        again
    }

    pub fn scans_outstanding(&self) -> bool {
        self.folders.iter().any(|f| f.scan_outstanding)
    }

    /// Stops every running upload before its next request.
    pub fn cancel_all_uploads(&self) {
        self.folders.iter().for_each(Folder::cancel_upload);
    }

    /// Starts a sync of one folder. [`Self::finish_sync`] must receive its result.
    pub fn begin_sync(
        &mut self,
        folder_id: &str,
        token: Option<SessionSecret>,
    ) -> Result<SyncJob, String> {
        let job = self.start_sync(folder_id, token)?;
        let index = self.index(folder_id)?;
        let folder = &mut self.folders[index];
        folder.quiet = false;
        folder.offline = false;
        folder.error = None;
        folder.error_stays = false;
        Ok(job)
    }

    /// [`Self::begin_sync`] for a poll: what the folder shows stays until the result is in.
    pub fn begin_background_sync(
        &mut self,
        folder_id: &str,
        token: Option<SessionSecret>,
    ) -> Result<SyncJob, String> {
        let job = self.start_sync(folder_id, token)?;
        let index = self.index(folder_id)?;
        self.folders[index].quiet = true;
        Ok(job)
    }

    /// Shows a running background sync as one the user asked for. False if there is none.
    pub fn promote(&mut self, folder_id: &str) -> bool {
        let Ok(index) = self.index(folder_id) else {
            return false;
        };
        let folder = &mut self.folders[index];
        let running = folder.syncing.is_some() && folder.quiet;
        if running {
            folder.quiet = false;
            folder.offline = false;
            folder.error = None;
            folder.error_stays = false;
        }
        running
    }

    pub fn is_quiet(&self, folder_id: &str) -> bool {
        self.index(folder_id).is_ok_and(|i| self.folders[i].quiet)
    }

    /// True if a sync is running; [`Self::take_again`] then reports it once it has ended.
    pub fn sync_again_after(&mut self, folder_id: &str) -> bool {
        let Ok(index) = self.index(folder_id) else {
            return false;
        };
        let folder = &mut self.folders[index];
        folder.again |= folder.syncing.is_some();
        folder.syncing.is_some()
    }

    pub fn take_again(&mut self, folder_id: &str) -> bool {
        self.index(folder_id)
            .is_ok_and(|i| std::mem::take(&mut self.folders[i].again))
    }

    fn start_sync(
        &mut self,
        folder_id: &str,
        token: Option<SessionSecret>,
    ) -> Result<SyncJob, String> {
        let index = self.index(folder_id)?;
        let limits = self.limits;
        let folder = &mut self.folders[index];
        if folder.record.paused {
            return Err("Resume sync to upload edits".into());
        }
        if folder.syncing.is_some() {
            return Err("This folder is already syncing".into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        folder.syncing = Some(Arc::clone(&cancel));
        Ok(SyncJob {
            batch: UploadBatch {
                token,
                remote_folder_id: folder.record.remote_folder_id.clone(),
                cancel,
                ..UploadBatch::default()
            },
            record: folder.record.clone(),
            limits,
        })
    }

    pub fn finish_sync(&mut self, done: SyncDone, now_ms: u64) -> Result<(), String> {
        let Ok(index) = self.index(&done.folder_id) else {
            return Ok(());
        };
        let folder = &mut self.folders[index];
        folder.syncing = None;
        if folder.record.root_path != done.root {
            return Ok(());
        }
        if folder.take_scan(done.scan).is_none() {
            return Err(FOLDER_UNAVAILABLE.into());
        }
        if folder.scan.truncated {
            return Err(SCAN_INCOMPLETE.into());
        }
        let previous = folder.record.clone();
        let mut batch = done.batch;
        // Pausing or stopping on purpose is not a failure.
        let stopped = batch.cancelled();
        if done.outcome.is_ok() {
            let changes = ChangeSet::between(&previous.baseline, &folder.scan);
            for path in changes.added.iter().chain(&changes.modified) {
                if !batch.acks.contains_key(path) && !batch.held.contains(path) {
                    let remote = previous.remote_files.get(path).cloned();
                    batch.ack(path, folder.scan.files.get(path).cloned(), remote);
                }
            }
            for path in &changes.deleted {
                if !batch.acks.contains_key(path) && !batch.held.contains(path) {
                    batch.ack(path, None, None);
                }
            }
        }
        folder.apply_batch(batch);
        folder.pending = ChangeSet::between(&folder.record.baseline, &folder.scan).len();
        let outcome = match done.outcome {
            Ok(()) => {
                folder.error = None;
                folder.offline = false;
                folder.record.last_synced_at = Some(now_ms);
                Ok(())
            }
            Err(_) if stopped => Ok(()),
            Err(error) => {
                match &error {
                    UploadError::Offline | UploadError::AuthRequired => folder.offline = true,
                    // A build with no uploader is not a broken folder: it stays pending.
                    UploadError::Unavailable => {}
                    UploadError::Failed(message) => {
                        folder.error_stays = folder.pending == 0;
                        folder.error = Some(message.clone());
                    }
                }
                Err(error.message().to_owned())
            }
        };
        if folder.record != previous {
            self.save().inspect_err(|_| {
                let folder = &mut self.folders[index];
                folder.record = previous;
                folder.pending = ChangeSet::between(&folder.record.baseline, &folder.scan).len();
            })?;
        }
        outcome
    }

    /// Scan, upload and apply on the calling thread.
    pub fn sync_now(
        &mut self,
        folder_id: &str,
        uploader: &dyn FolderUploader,
        now_ms: u64,
    ) -> Result<(), String> {
        self.sync_now_with(folder_id, None, uploader, now_ms)
    }

    pub fn sync_now_with(
        &mut self,
        folder_id: &str,
        token: Option<SessionSecret>,
        uploader: &dyn FolderUploader,
        now_ms: u64,
    ) -> Result<(), String> {
        let done = self.begin_sync(folder_id, token)?.run(uploader);
        self.finish_sync(done, now_ms)
    }

    fn index(&self, folder_id: &str) -> Result<usize, String> {
        self.folders
            .iter()
            .position(|f| f.record.folder_id == folder_id)
            .ok_or_else(|| "Unknown folder".to_owned())
    }

    fn save(&self) -> Result<(), String> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        if let Some(error) = &self.load_error {
            return Err(error.clone());
        }
        save_registry(path, self.records().cloned().collect())
    }
}

impl FolderRecord {
    fn remote_ids_ok(&self) -> bool {
        self.remote_folder_id.as_deref().is_none_or(server_id_ok)
            && self
                .remote_files
                .values()
                .all(|f| server_id_ok(&f.artifact_id))
            && self.remote_files.iter().all(|(path, f)| {
                f.bundle.as_deref().is_none_or(|dir| {
                    classify_path(&format!("{dir}/index.html")).is_ok() && is_inside(path, dir)
                })
            })
    }
}

/// An id the server issued, safe to put in a path.
pub(crate) fn server_id_ok(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn load_registry(path: &Path) -> Result<Vec<FolderRecord>, String> {
    const UNREADABLE: &str = "Synced folder settings could not be read";
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(UNREADABLE.into()),
    };
    if !meta.is_file() {
        return Err(UNREADABLE.into());
    }
    let bytes = read_bounded(None, path, &meta, MAX_REGISTRY_BYTES).ok_or(UNREADABLE)?;
    let file: RegistryFile = serde_json::from_slice(&bytes).map_err(|_| UNREADABLE)?;
    if file.version != 1
        || file.folders.len() > MAX_FOLDERS
        || file
            .folders
            .iter()
            .any(|f| !f.root_path.is_absolute() || !f.remote_ids_ok())
    {
        return Err(UNREADABLE.into());
    }
    Ok(file.folders)
}

/// Atomic `0o600` write through an exclusively created temp file; refuses a symlinked target.
fn save_registry(path: &Path, folders: Vec<FolderRecord>) -> Result<(), String> {
    const FAILED: &str = "Could not save synced folder settings";
    if fs::symlink_metadata(path).is_ok_and(|m| !m.is_file()) {
        return Err(FAILED.into());
    }
    let parent = path.parent().ok_or(FAILED)?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(parent).map_err(|_| FAILED)?;
    let json = serde_json::to_vec_pretty(&RegistryFile {
        version: 1,
        folders,
    })
    .map_err(|_| FAILED)?;
    if json.len() as u64 > MAX_REGISTRY_BYTES {
        return Err(FAILED.into());
    }
    let mut suffix = [0u8; 16];
    rune_rand::fill_os_random(&mut suffix).map_err(|_| FAILED)?;
    let tmp = path.with_extension(format!("json.{}.tmp", hex(&suffix)));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp).map_err(|_| FAILED)?;
    let written = file.write_all(&json).and_then(|()| file.sync_all());
    drop(file);
    written.and_then(|()| fs::rename(&tmp, path)).map_err(|_| {
        let _ = fs::remove_file(&tmp);
        FAILED.to_owned()
    })
}

/// Per-user directory holding this shell's settings files.
pub fn default_data_dir() -> Option<PathBuf> {
    let var = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty());
    let base = if cfg!(target_os = "macos") {
        PathBuf::from(var("HOME")?).join("Library/Application Support")
    } else if cfg!(windows) {
        PathBuf::from(var("APPDATA")?)
    } else {
        var("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| var("HOME").map(|h| PathBuf::from(h).join(".config")))?
    };
    base.is_absolute().then(|| base.join("Open Artifacts"))
}
