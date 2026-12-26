//! Local folder sync: the persistent folder registry, a bounded no-follow scanner and the
//! per-folder state machine.
//!
//! The path rules, denylist, extensions and limits are a port of
//! `packages/local-sync/src/safety.ts`. The registry (`synced-folders.json`) is specific to
//! this shell: Electron keeps its sync state in `local-sync.sqlite`, which is not read here.
//!
//! Nothing here uploads. A folder's baseline only advances when a [`FolderUploader`]
//! acknowledges the change set, so edits stay "pending" until they have really left.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const REGISTRY_FILE_NAME: &str = "synced-folders.json";
pub const UPLOAD_UNAVAILABLE: &str =
    "Upload is not available in this build. Your files stay on this computer.";
pub const FOLDER_UNAVAILABLE: &str = "Folder unavailable on this computer";
const SCAN_INCOMPLETE: &str = "Folder is too large or partly unreadable";
const MAX_REGISTRY_BYTES: u64 = 16 * 1024 * 1024;
const MAX_FOLDERS: usize = 64;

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
    {
        return Err(SkipReason::PathTraversal);
    }
    let segments: Vec<&str> = rel_path.split('/').collect();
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

fn hex(bytes: &[u8]) -> String {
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

/// Sends a change set to the instance. Returning `Ok` is the only thing that clears
/// pending changes.
pub trait FolderUploader: Send + Sync {
    fn upload(&self, folder: &FolderRecord, changes: &ChangeSet) -> Result<(), String>;
}

pub struct UnavailableUploader;

impl FolderUploader for UnavailableUploader {
    fn upload(&self, _: &FolderRecord, _: &ChangeSet) -> Result<(), String> {
        Err(UPLOAD_UNAVAILABLE.into())
    }
}

struct Folder {
    record: FolderRecord,
    scan: FolderScan,
    pending: usize,
    error: Option<String>,
    syncing: bool,
}

impl Folder {
    fn new(record: FolderRecord) -> Self {
        Self {
            record,
            scan: FolderScan::default(),
            pending: 0,
            error: None,
            syncing: false,
        }
    }

    fn status(&self) -> FolderStatus {
        FolderStatus {
            state: if self.record.paused {
                SyncState::Paused
            } else if let Some(error) = &self.error {
                SyncState::Error(error.clone())
            } else if self.syncing {
                SyncState::Syncing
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
        match scan_folder(&self.record.root_path, limits) {
            Ok(scan) => {
                let changes = ChangeSet::between(&self.record.baseline, &scan);
                self.pending = changes.len();
                self.error = scan.truncated.then(|| SCAN_INCOMPLETE.to_owned());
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
}

#[derive(Default)]
pub struct FolderSyncEngine {
    /// `None` keeps the registry in memory (tests and headless scenes).
    path: Option<PathBuf>,
    /// Set when the file on disk could not be trusted; it is then never overwritten.
    load_error: Option<String>,
    folders: Vec<Folder>,
    pub limits: ScanLimits,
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
        });
        folder.rescan(&self.limits);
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
        self.folders[index].record.paused = paused;
        self.save().inspect_err(|_| {
            self.folders[index].record.paused = previous;
        })
    }

    /// Stops tracking a folder. Files on disk are never touched.
    pub fn remove(&mut self, folder_id: &str) -> Result<(), String> {
        let index = self.index(folder_id)?;
        let folder = self.folders.remove(index);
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
        let limits = self.limits;
        self.folders[index].rescan(&limits);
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

    /// Re-scans and hands the changes to `uploader`; the baseline moves only on success.
    pub fn sync_now(
        &mut self,
        folder_id: &str,
        uploader: &dyn FolderUploader,
        now_ms: u64,
    ) -> Result<(), String> {
        let index = self.index(folder_id)?;
        let limits = self.limits;
        let folder = &mut self.folders[index];
        if folder.record.paused {
            return Err("Resume sync to upload edits".into());
        }
        let Some(changes) = folder.rescan(&limits) else {
            return Err(FOLDER_UNAVAILABLE.into());
        };
        if folder.scan.truncated {
            return Err(SCAN_INCOMPLETE.into());
        }
        let previous = folder.record.clone();
        if !changes.is_empty() {
            folder.syncing = true;
            let outcome = uploader.upload(&folder.record, &changes);
            folder.syncing = false;
            if let Err(error) = outcome {
                // A build with no uploader is not a broken folder: it stays pending.
                if error != UPLOAD_UNAVAILABLE {
                    folder.error = Some(error.clone());
                }
                return Err(error);
            }
            let mut baseline = folder.scan.files.clone();
            for path in &folder.scan.conflicts {
                if let Some(old) = folder.record.baseline.get(path) {
                    baseline.insert(path.clone(), old.clone());
                }
            }
            folder.record.baseline = baseline;
            folder.pending = 0;
        }
        folder.record.last_synced_at = Some(now_ms);
        self.save().inspect_err(|_| {
            let folder = &mut self.folders[index];
            folder.record = previous;
            folder.pending = changes.len();
        })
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
        || file.folders.iter().any(|f| !f.root_path.is_absolute())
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
