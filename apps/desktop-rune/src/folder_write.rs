//! The only code that changes files inside a synced folder: pulled pages, conflict copies and
//! removals. Ports `writeLocalFileAtomic`, `writeConflictCopySafe` and `deleteLocalFileSafe`
//! from `packages/local-sync`. Every path is classified, no parent may be a symlink, and a
//! file is only replaced or removed while it still holds the bytes it was expected to hold.

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::folder_sync::{FileKind, ScanLimits, classify_path, hex, read_bounded};

/// Scans, watches and uploads all ignore names with this prefix.
pub const TEMP_PREFIX: &str = ".oa-tmp-";
const MAX_NAME_BYTES: usize = 255;

/// The absolute path of `rel` under `root`, creating missing parents. `root` must still be the
/// real directory the folder was added as.
fn contained(root: &Path, rel: &str, create: bool) -> Option<PathBuf> {
    classify_path(rel).ok()?;
    if fs::canonicalize(root).ok()? != root {
        return None;
    }
    let mut dir = root.to_path_buf();
    let mut segments: Vec<&str> = rel.split('/').collect();
    let name = segments.pop()?;
    for segment in segments {
        dir.push(segment);
        match fs::symlink_metadata(&dir) {
            Ok(meta) if meta.is_dir() => {}
            Err(e) if e.kind() == ErrorKind::NotFound && create => fs::create_dir(&dir).ok()?,
            _ => return None,
        }
        if fs::canonicalize(&dir).ok()? != dir {
            return None;
        }
    }
    Some(dir.join(name))
}

/// The SHA-256 of the regular file at `path`, `Ok(None)` if nothing is there.
fn current_hash(root: &Path, path: &Path) -> Result<Option<String>, ()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    if !meta.is_file() {
        return Err(());
    }
    let limit = ScanLimits::default().max_file_bytes;
    let bytes = read_bounded(Some(root), path, &meta, limit).ok_or(())?;
    Ok(Some(hex(&Sha256::digest(&bytes))))
}

fn temp_file(dir: &Path, bytes: &[u8], keep_mode_of: Option<&Path>) -> Option<PathBuf> {
    let mut suffix = [0u8; 8];
    rune_rand::fill_os_random(&mut suffix).ok()?;
    let tmp = dir.join(format!("{TEMP_PREFIX}{}", hex(&suffix)));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .ok()?;
    let mut written = file.write_all(bytes);
    let kept = keep_mode_of.and_then(|p| fs::symlink_metadata(p).ok());
    if let Some(meta) = kept.filter(fs::Metadata::is_file) {
        written = written.and_then(|()| file.set_permissions(meta.permissions()));
    }
    let written = written.and_then(|()| file.sync_all());
    drop(file);
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
        return None;
    }
    Some(tmp)
}

/// Moves `tmp` to `target` only if `target` does not exist.
fn publish_new(tmp: &Path, target: &Path) -> std::io::Result<()> {
    let result = match fs::hard_link(tmp, target) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => Err(e),
        // Filesystems without hard links (exFAT, some network shares).
        Err(_) if fs::symlink_metadata(target).is_err_and(|e| e.kind() == ErrorKind::NotFound) => {
            return fs::rename(tmp, target);
        }
        Err(e) => Err(e),
    };
    let _ = fs::remove_file(tmp);
    result
}

/// Atomically writes `rel`. `expected` is the hash the file must still have, or `None` if it
/// must not exist. Returns false, changing nothing, when that no longer holds.
pub fn write_file(root: &Path, rel: &str, bytes: &[u8], expected: Option<&str>) -> bool {
    let limits = ScanLimits::default();
    let limit = match classify_path(rel) {
        Ok(FileKind::Doc) => limits.max_doc_bytes,
        Ok(_) => limits.max_file_bytes,
        Err(_) => return false,
    };
    if bytes.len() as u64 > limit {
        return false;
    }
    let Some(target) = contained(root, rel, true) else {
        return false;
    };
    let Some(dir) = target.parent() else {
        return false;
    };
    let Some(tmp) = temp_file(dir, bytes, expected.map(|_| target.as_path())) else {
        return false;
    };
    let written = match expected {
        None => publish_new(&tmp, &target).is_ok(),
        // Checked last, right before the rename.
        Some(hash) => {
            current_hash(root, &target) == Ok(Some(hash.to_owned()))
                && fs::rename(&tmp, &target).is_ok()
        }
    };
    if !written {
        let _ = fs::remove_file(&tmp);
    }
    written
}

/// Removes `rel` only while it still hashes to `expected`.
pub fn remove_unchanged(root: &Path, rel: &str, expected: &str) -> bool {
    contained(root, rel, false).is_some_and(|target| {
        current_hash(root, &target) == Ok(Some(expected.to_owned()))
            && fs::remove_file(target).is_ok()
    })
}

/// `YYYY-MM-DD HH-MM` in UTC (Electron stamps local time, which `std` cannot read).
pub fn conflict_stamp(unix_ms: u64) -> String {
    let secs = unix_ms / 1000;
    let (days, rest) = (secs / 86_400, secs % 86_400);
    // Howard Hinnant's civil-from-days.
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z % 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + u64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}-{:02}",
        rest / 3600,
        rest % 3600 / 60
    )
}

fn truncated(text: &str, max: usize) -> &str {
    let mut end = text.len().min(max);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// `buildConflictCopyName`: `dir/stem (conflict <stamp>)[ (n)].ext`, at most 255 name bytes.
pub fn conflict_copy_name(rel: &str, stamp: &str, attempt: u32) -> String {
    let (dir, name) = rel.split_at(rel.rfind('/').map_or(0, |i| i + 1));
    let (stem, ext) = name.split_at(name.rfind('.').filter(|i| *i > 0).unwrap_or(name.len()));
    let mut tail = format!(" (conflict {stamp})");
    if attempt >= 2 {
        tail.push_str(&format!(" ({attempt})"));
    }
    tail.push_str(truncated(ext, 64));
    let stem = truncated(stem, MAX_NAME_BYTES.saturating_sub(tail.len()));
    format!("{dir}{stem}{tail}")
}

/// Writes `bytes` beside `rel` without replacing anything. A copy that already holds these
/// bytes is reused, so a retry never piles up duplicates.
pub fn write_conflict_copy(
    root: &Path,
    rel: &str,
    bytes: &[u8],
    stamp: &str,
    existing: impl Iterator<Item = String>,
) -> Option<String> {
    let hash = hex(&Sha256::digest(bytes));
    for copy in existing {
        if let Some(path) = contained(root, &copy, false)
            && current_hash(root, &path) == Ok(Some(hash.clone()))
        {
            return Some(copy);
        }
    }
    (1..=99)
        .map(|attempt| conflict_copy_name(rel, stamp, attempt))
        .find(|copy| write_file(root, copy, bytes, None))
}
