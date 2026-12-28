//! Update download, verification and install handoff (`desktop-updater.ts`, `update-verifier.ts`).
//!
//! Bytes are streamed into a `0o600` file in a private cache directory, checked against the
//! release manifest's digest as they arrive, re-read from disk before they are renamed into place
//! and again before they are handed to the platform. Nothing here runs a shell.

use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use rune_http::{ClientConfig, Request};
use rune_update::model::TargetOs;
use rune_update::transport::{
    HttpRequest, HttpResponse, Transport, TransportError, UreqTransport, copy_verified,
};
use sha2::{Digest, Sha256};
use url::Url;

use crate::auth::tls_http_client;
use crate::folder_sync::default_data_dir;
use crate::updater::{
    DESKTOP_R2_DOWNLOADS_PREFIX, DESKTOP_RELEASES_DOWNLOAD_PREFIX, DESKTOP_UPDATE_FEED_URL,
    DesktopUpdateController, MAX_UPDATE_PAYLOAD_BYTES, UpdateOffer, UpdaterError,
    current_target_platform, is_allowed_immutable_asset_url, redact_url_for_log,
};

/// Where GitHub serves release assets from, besides the release path itself.
const ASSET_HOSTS: &[&str] = &[
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];
const MAX_REDIRECTS: usize = 5;
/// Set on a relaunched app so it waits for the old one to release the single-instance lock.
pub const RELAUNCH_ENV: &str = "OA_DESKTOP_RELAUNCH";
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const HEADER_TIMEOUT: Duration = Duration::from_secs(30);

fn is_loopback(url: &Url) -> bool {
    url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
}

fn has_raw_path_traversal(raw_url_or_location: &str) -> bool {
    if raw_url_or_location.contains('#')
        || raw_url_or_location.bytes().any(|b| b.is_ascii_control())
    {
        return true;
    }
    let before_query = raw_url_or_location
        .split_once('?')
        .map_or(raw_url_or_location, |(path_part, _)| path_part);
    let lower = before_query.to_ascii_lowercase();
    before_query.contains('\\')
        || before_query.contains("..")
        || lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
}

/// Whether a download may be redirected to `url`.
///
/// - Repository (`github.com/.../releases/download/...`) and R2 (`downloads.open-artifacts.com/desktop/...`)
///   hops must satisfy the full immutable asset URL contract (`is_allowed_immutable_asset_url`):
///   exact `vX.Y.Z-desktop[.N]` tag, matching allowed filename, and zero query/fragment/traversal.
/// - GitHub asset CDN hosts (`objects.githubusercontent.com`, `release-assets.githubusercontent.com`)
///   may carry signed query strings over HTTPS with no fragments, credentials, custom ports, or
///   path traversal.
pub fn is_allowed_redirect(url: &str, allow_loopback_http: bool) -> bool {
    if has_raw_path_traversal(url) {
        return false;
    }
    let Ok(parsed) = Url::parse(url) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.fragment().is_some() {
        return false;
    }
    if allow_loopback_http && is_loopback(&parsed) {
        return true;
    }
    if parsed.scheme() != "https" || parsed.port().is_some() {
        return false;
    }
    if parsed.host_str().is_some_and(|h| ASSET_HOSTS.contains(&h)) {
        return parsed.path().len() > 1;
    }
    is_allowed_immutable_asset_url(url)
}

/// Payload transport that follows redirects only between the release hosts. `UreqTransport`
/// follows any HTTPS redirect, so it is used for the manifest alone.
pub struct AssetTransport {
    allow_loopback_http: bool,
}

impl AssetTransport {
    pub fn new(allow_loopback_http: bool) -> Self {
        Self {
            allow_loopback_http,
        }
    }
}

impl Transport for AssetTransport {
    fn get(&self, req: &HttpRequest) -> Result<HttpResponse, TransportError> {
        let timeout = req.timeout.unwrap_or(DOWNLOAD_TIMEOUT);
        let client = tls_http_client(
            ClientConfig::new()
                .connect_timeout(Some(HEADER_TIMEOUT))
                .header_timeout(Some(HEADER_TIMEOUT))
                .timeout(Some(timeout)),
        );
        let mut url = req.url.clone();
        for _ in 0..=MAX_REDIRECTS {
            if !is_allowed_redirect(&url, self.allow_loopback_http) {
                return Err(TransportError::RedirectRefused(format!(
                    "refusing update host: {}",
                    redact_url_for_log(&url)
                )));
            }
            // Send the normalized form, which is the one that was checked.
            url = Url::parse(&url)
                .map_err(|e| TransportError::Network(e.to_string()))?
                .into();
            let response = client
                .send(&Request::get(&url).timeout(timeout))
                .map_err(|e| TransportError::Network(e.to_string()))?;
            let status = response.status();
            if matches!(status, 301 | 302 | 303 | 307 | 308) {
                let Some(location) = response.header("location") else {
                    return Err(TransportError::RedirectRefused(
                        "redirect without a usable Location".into(),
                    ));
                };
                if has_raw_path_traversal(location) {
                    return Err(TransportError::RedirectRefused(
                        "refusing update redirect with unsafe path".into(),
                    ));
                }
                let Some(next) = Url::parse(&url)
                    .ok()
                    .and_then(|base| base.join(location).ok())
                else {
                    return Err(TransportError::RedirectRefused(
                        "redirect without a usable Location".into(),
                    ));
                };
                url = next.into();
                continue;
            }
            return Ok(HttpResponse {
                status,
                headers: Vec::new(),
                body: Box::new(response.into_body()),
            });
        }
        Err(TransportError::RedirectRefused("too many redirects".into()))
    }
}

/// Manifest reads go through `UreqTransport`, payloads through [`AssetTransport`].
pub struct ReleaseTransport {
    manifest: UreqTransport,
    asset: AssetTransport,
}

impl Default for ReleaseTransport {
    fn default() -> Self {
        Self {
            manifest: UreqTransport::new(),
            asset: AssetTransport::new(false),
        }
    }
}

/// Mutable update feed manifests hosted directly under `DESKTOP_R2_DOWNLOADS_PREFIX`.
const R2_MANIFEST_FILES: &[&str] = &["latest-mac.yml", "latest.yml", "latest-linux.yml"];

/// Returns true only for exact R2 manifest URLs (`https://downloads.open-artifacts.com/desktop/latest*.yml`)
/// with no query, fragment, or extra path segments.
pub(crate) fn is_r2_manifest_url(url: &str) -> bool {
    url.strip_prefix(DESKTOP_R2_DOWNLOADS_PREFIX)
        .is_some_and(|rest| R2_MANIFEST_FILES.contains(&rest))
}

impl Transport for ReleaseTransport {
    fn get(&self, req: &HttpRequest) -> Result<HttpResponse, TransportError> {
        if is_r2_manifest_url(&req.url) {
            self.manifest.get(req)
        } else if req.url.starts_with(DESKTOP_RELEASES_DOWNLOAD_PREFIX)
            || req.url.starts_with(DESKTOP_R2_DOWNLOADS_PREFIX)
        {
            self.asset.get(req)
        } else {
            Err(TransportError::RedirectRefused(format!(
                "refusing update host: {}",
                redact_url_for_log(&req.url)
            )))
        }
    }
}

/// A downloaded artifact whose bytes matched the release manifest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StagedArtifact {
    pub version: String,
    pub path: PathBuf,
    pub size: u64,
    /// SHA-256 of exactly the bytes the manifest digest was checked over.
    pub sha256: String,
}

pub fn default_updates_dir() -> Option<PathBuf> {
    default_data_dir().map(|dir| dir.join("updates"))
}

fn io_error(what: &str) -> impl Fn(io::Error) -> UpdaterError {
    move |e| UpdaterError::Verification(format!("{what}: {e}"))
}

/// Creates `dir` owner-only and refuses a link or a file in its place.
fn private_dir(dir: &Path) -> Result<(), UpdaterError> {
    if let Some(parent) = dir.parent() {
        fs::create_dir_all(parent).map_err(io_error("update cache"))?;
    }
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(dir) {
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => {
            return Err(io_error("update cache")(e));
        }
        _ => {}
    }
    let meta = fs::symlink_metadata(dir).map_err(io_error("update cache"))?;
    if !meta.is_dir() {
        return Err(UpdaterError::Verification(
            "Update cache is not a plain directory".into(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(io_error("update cache"))?;
    }
    Ok(())
}

struct Cancellable<'a, R> {
    inner: R,
    cancel: &'a AtomicBool,
}

impl<R: Read> Read for Cancellable<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.cancel.load(Ordering::Acquire) {
            return Err(io::Error::other("cancelled"));
        }
        self.inner.read(buf)
    }
}

struct Hashing<'a> {
    file: File,
    sha256: &'a mut Sha256,
}

impl Write for Hashing<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.file.write(buf)?;
        self.sha256.update(&buf[..n]);
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// SHA-256 and length of a regular file, opened without following a link.
fn hash_file(path: &Path) -> Result<(String, u64), UpdaterError> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let linked = fs::symlink_metadata(path).map_err(io_error("update file"))?;
    let mut file = options.open(path).map_err(io_error("update file"))?;
    let meta = file.metadata().map_err(io_error("update file"))?;
    if !linked.is_file() || !meta.is_file() {
        return Err(UpdaterError::Verification(
            "Update file is not a regular file".into(),
        ));
    }
    let mut sha256 = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut size = 0u64;
    loop {
        let n = file.read(&mut buf).map_err(io_error("update file"))?;
        if n == 0 {
            break;
        }
        size += n as u64;
        sha256.update(&buf[..n]);
    }
    Ok((hex(&sha256.finalize()), size))
}

/// Re-checks a staged artifact on disk, immediately before it is handed to the platform.
pub fn verify_staged(staged: &StagedArtifact) -> Result<(), UpdaterError> {
    let (actual, size) = hash_file(&staged.path)?;
    if actual != staged.sha256 || size != staged.size {
        return Err(UpdaterError::Sha256Mismatch {
            expected: staged.sha256.clone(),
            actual,
        });
    }
    Ok(())
}

/// One update is kept. A fresh partial file may belong to another attempt, so only an old one,
/// left by an interrupted run, is removed.
fn remove_old_downloads(dir: &Path, keep: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for path in entries.flatten().map(|e| e.path()) {
        let partial = path.extension().is_some_and(|e| e == "part");
        let stale = || {
            fs::symlink_metadata(&path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|at| at.elapsed().ok())
                .is_some_and(|age| age > DOWNLOAD_TIMEOUT * 2)
        };
        if path != keep && (!partial || stale()) {
            let _ = fs::remove_file(path);
        }
    }
}

/// Downloads `offer` into `dir`. On any failure or cancellation nothing is left behind.
pub fn download_update(
    transport: &dyn Transport,
    offer: &UpdateOffer,
    dir: &Path,
    cancel: &AtomicBool,
    mut on_percent: impl FnMut(u8),
    on_verifying: impl FnOnce(),
) -> Result<StagedArtifact, UpdaterError> {
    if offer.size == 0 || offer.size > MAX_UPDATE_PAYLOAD_BYTES {
        return Err(UpdaterError::Verification(
            "Update size is out of bounds".into(),
        ));
    }
    let name = offer
        .url
        .rsplit('/')
        .next()
        .filter(|n| {
            !n.is_empty()
                && !n.starts_with('.')
                && !n.contains(['\\', '?', '#', ':'])
                && !n.chars().any(char::is_control)
        })
        .ok_or_else(|| UpdaterError::DisallowedAssetUrl("Unusable asset name".into()))?;
    private_dir(dir)?;
    // Each attempt has its own file, so a cancelled one can only remove its own.
    let mut suffix = [0u8; 8];
    rune_rand::fill_os_random(&mut suffix)
        .map_err(|_| UpdaterError::Verification("No random source".into()))?;
    let part = dir.join(format!("{name}.{}.part", hex(&suffix)));
    let target = dir.join(name);

    let result = (|| {
        let cancelled = || cancel.load(Ordering::Acquire);
        if cancelled() {
            return Err(UpdaterError::Cancelled);
        }
        let response = transport
            .get(&HttpRequest {
                url: offer.url.clone(),
                headers: Vec::new(),
                timeout: Some(DOWNLOAD_TIMEOUT),
            })
            .map_err(|e| UpdaterError::Transport(e.to_string()))?;
        if response.status != 200 {
            return Err(UpdaterError::Transport(format!(
                "Update download failed with HTTP {}",
                response.status
            )));
        }
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut sha256 = Sha256::new();
        let mut writer = Hashing {
            file: options.open(&part).map_err(io_error("update file"))?,
            sha256: &mut sha256,
        };
        let mut reader = Cancellable {
            // One byte past the manifest size is enough to refuse a longer body.
            inner: response.body.take(offer.size.saturating_add(1)),
            cancel,
        };
        let mut last = 0;
        let copied = copy_verified(
            &mut reader,
            &mut writer,
            offer.size,
            offer.checksum,
            |read, total| {
                let percent = (read.saturating_mul(100) / total.max(1)).min(100) as u8;
                if percent != last {
                    last = percent;
                    on_percent(percent);
                }
            },
        );
        if cancelled() {
            return Err(UpdaterError::Cancelled);
        }
        copied.map_err(|e| UpdaterError::Verification(e.to_string()))?;
        writer.file.sync_all().map_err(io_error("update file"))?;
        drop(writer);
        on_verifying();
        let staged = StagedArtifact {
            version: offer.version.clone(),
            path: part.clone(),
            size: offer.size,
            sha256: hex(&sha256.finalize()),
        };
        verify_staged(&staged)?;
        fs::rename(&part, &target).map_err(io_error("update file"))?;
        remove_old_downloads(dir, &target);
        Ok(StagedArtifact {
            path: target.clone(),
            ..staged
        })
    })();
    if result.is_err() {
        let _ = fs::remove_file(&part);
    }
    result
}

/// How a verified artifact is opened on each platform.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Handoff {
    /// Run `program` with these arguments, each passed as is.
    Spawn {
        program: OsString,
        args: Vec<OsString>,
    },
    /// Swap the running AppImage for the new one, then start it.
    Replace { target: PathBuf, source: PathBuf },
}

pub fn handoff_for(os: TargetOs, artifact: &Path, appimage: Option<&Path>) -> Handoff {
    let spawn = |program: &str, arg: &Path| Handoff::Spawn {
        program: program.into(),
        args: vec![arg.into()],
    };
    match os {
        TargetOs::Macos => spawn("/usr/bin/open", artifact),
        TargetOs::Windows => Handoff::Spawn {
            program: artifact.into(),
            args: Vec::new(),
        },
        TargetOs::Linux => match appimage {
            Some(target) if artifact.extension().is_some_and(|e| e != "zst") => Handoff::Replace {
                target: target.into(),
                source: artifact.into(),
            },
            _ => spawn("xdg-open", artifact.parent().unwrap_or(artifact)),
        },
    }
}

/// Copies `source` over `target` and launches it, restoring the old file if the launch fails.
pub fn replace_and_launch(
    target: &Path,
    source: &Path,
    launch: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<()> {
    let sibling = |suffix: &str| {
        let mut name = target.as_os_str().to_owned();
        name.push(suffix);
        PathBuf::from(name)
    };
    let (next, backup) = (sibling(".next"), sibling(".previous"));
    let _ = fs::remove_file(&next);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o755);
    }
    let mut out = options.open(&next)?;
    io::copy(&mut File::open(source)?, &mut out)?;
    out.sync_all()?;
    // Closed before launch: a file open for writing cannot be executed.
    drop(out);
    fs::rename(target, &backup)?;
    let launched = fs::rename(&next, target).and_then(|()| launch(target));
    if launched.is_err() {
        fs::rename(&backup, target)?;
        let _ = fs::remove_file(&next);
    } else {
        let _ = fs::remove_file(&backup);
    }
    launched
}

/// `APPIMAGE` is only replaced when it names a real file by its absolute path.
pub fn usable_appimage(value: OsString) -> Option<PathBuf> {
    let path = PathBuf::from(value);
    (path.is_absolute() && fs::symlink_metadata(&path).is_ok_and(|m| m.is_file())).then_some(path)
}

pub trait UpdateInstaller: Send + Sync {
    /// Starts the platform installer. The app quits once this returns `Ok`.
    fn install(&self, artifact: &StagedArtifact) -> Result<(), String>;
}

pub struct SystemInstaller;

impl UpdateInstaller for SystemInstaller {
    fn install(&self, artifact: &StagedArtifact) -> Result<(), String> {
        verify_staged(artifact).map_err(|e| e.to_string())?;
        let os = TargetOs::current().unwrap_or(TargetOs::Linux);
        let appimage = std::env::var_os("APPIMAGE").and_then(usable_appimage);
        match handoff_for(os, &artifact.path, appimage.as_deref()) {
            Handoff::Spawn { program, args } => Command::new(program)
                .args(args)
                .spawn()
                .map(drop)
                .map_err(|e| e.to_string()),
            Handoff::Replace { target, source } => replace_and_launch(&target, &source, |app| {
                Command::new(app).env(RELAUNCH_ENV, "1").spawn().map(drop)
            })
            .map_err(|e| e.to_string()),
        }
    }
}

/// What a download needs; tests swap the transport, directory and installer.
#[derive(Clone)]
pub struct UpdateService {
    pub current_version: String,
    pub feed_url: String,
    pub allow_loopback_http: bool,
    pub transport: Arc<dyn Transport + Send + Sync>,
    pub dir: Option<PathBuf>,
    pub installer: Arc<dyn UpdateInstaller>,
}

impl UpdateService {
    pub fn production() -> Self {
        Self {
            current_version: env!("CARGO_PKG_VERSION").into(),
            feed_url: DESKTOP_UPDATE_FEED_URL.into(),
            allow_loopback_http: false,
            transport: Arc::new(ReleaseTransport::default()),
            dir: default_updates_dir(),
            installer: Arc::new(SystemInstaller),
        }
    }

    /// Reads the manifest and downloads what it offers.
    pub fn download(
        &self,
        cancel: &AtomicBool,
        on_percent: impl FnMut(u8),
        on_verifying: impl FnOnce(),
    ) -> Result<StagedArtifact, UpdaterError> {
        let controller = DesktopUpdateController::new(
            self.current_version.clone(),
            self.feed_url.clone(),
            current_target_platform(),
            self.allow_loopback_http,
        );
        let offer = controller
            .offer(self.transport.as_ref())?
            .ok_or_else(|| UpdaterError::InvalidState("No update is offered".into()))?;
        let dir = self
            .dir
            .as_deref()
            .ok_or_else(|| UpdaterError::InvalidState("No update cache directory".into()))?;
        download_update(
            self.transport.as_ref(),
            &offer,
            dir,
            cancel,
            on_percent,
            on_verifying,
        )
    }
}
