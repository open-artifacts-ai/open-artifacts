//! Auto-update controller wired to `rune-update` (`ElectronYamlFeed` adapter, streaming
//! SHA-256 / SHA-512 verification via `VerifiedBodyReader`, and `rune_update::machine`
//! lifecycle transitions).
//!
//! Maintains 1:1 compatibility with Open Artifacts' existing `electron-updater` feed
//! (`https://downloads.open-artifacts.com/desktop/latest-mac.yml`, `latest.yml`, `latest-linux.yml`)
//! and immutable `vX.Y.Z-desktop[.N]` release assets.

use std::fmt;
use std::io::Read;
use std::sync::Arc;

use rune_update::feed::{CheckCtx, ElectronYamlFeed, Feed, FeedOutcome, ManifestCache};
use rune_update::machine::{self, Event as MachineEvent, State as MachineState, Target, View};
use rune_update::model::{
    BuildChannel, Checksum, InstallKind, LinuxPkgKind, TargetArch, TargetOs, TargetPlatform,
    UpdateError,
};
use rune_update::transport::{HttpRequest, Transport, UreqTransport, copy_verified};
use sha2::{Digest, Sha256};
use url::Url;

use crate::state::UpdateBannerState;

pub const DESKTOP_UPDATE_FEED_URL: &str = "https://downloads.open-artifacts.com/desktop";
pub const DESKTOP_R2_DOWNLOADS_PREFIX: &str = "https://downloads.open-artifacts.com/desktop/";
pub const DESKTOP_RELEASES_DOWNLOAD_PREFIX: &str =
    "https://github.com/open-artifacts-ai/open-artifacts/releases/download/";
/// Hard ceiling on staged desktop update payloads (512 MiB) to prevent memory exhaustion
/// from tampered manifests or unbounded HTTP streams.
pub const MAX_UPDATE_PAYLOAD_BYTES: u64 = 512 * 1024 * 1024;

const ALLOWED_ASSET_SUFFIXES: &[&str] = &[
    "mac-arm64.zip",
    "mac-x64.zip",
    "win-x64-setup.exe",
    "linux-x86_64.AppImage",
    "linux-x86_64.tar.zst",
    "linux-arm64.AppImage",
    "linux-arm64.tar.zst",
];

/// Verified staged update payload ready for quit-and-install handoff.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StagedUpdate {
    pub version: String,
    pub url: String,
    pub byte_len: u64,
    pub sha256_hex: String,
    pub feed_checksum: String,
    /// Reference-counted verified payload buffer so returning & storing avoids duplicating bytes.
    pub bytes: Arc<Vec<u8>>,
}

/// A newer release that passed the version, host and size rules.
#[derive(Clone, Debug)]
pub struct UpdateOffer {
    pub version: String,
    pub url: String,
    pub size: u64,
    pub checksum: Checksum,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdateCheckOutcome {
    UpToDate,
    NotModified,
    NoTarget,
    Deferred { version: String },
    Ready(StagedUpdate),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdaterError {
    InvalidFeedUrl(String),
    InvalidVersion(String),
    DisallowedAssetUrl(String),
    PayloadTooLarge { size: u64, max: u64 },
    Sha256Mismatch { expected: String, actual: String },
    Verification(String),
    Transport(String),
    InvalidState(String),
    Cancelled,
}

impl UpdaterError {
    /// Plain human error copy safe for UI notices.
    pub fn user_message(&self) -> &'static str {
        match self {
            Self::InvalidFeedUrl(_)
            | Self::InvalidVersion(_)
            | Self::DisallowedAssetUrl(_)
            | Self::PayloadTooLarge { .. }
            | Self::Sha256Mismatch { .. }
            | Self::Verification(_) => "An update could not be verified and was skipped.",
            Self::Transport(_) => "Could not check for updates right now. Try again later.",
            Self::InvalidState(_) => "Update is not ready yet.",
            Self::Cancelled => "Update download cancelled.",
        }
    }
}

impl fmt::Display for UpdaterError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidFeedUrl(m)
            | Self::InvalidVersion(m)
            | Self::DisallowedAssetUrl(m)
            | Self::Verification(m)
            | Self::Transport(m)
            | Self::InvalidState(m) => f.write_str(m),
            Self::Cancelled => f.write_str("Update download cancelled"),
            Self::PayloadTooLarge { size, max } => {
                write!(
                    f,
                    "Update payload size ({size} bytes) exceeds maximum allowed ({max} bytes)"
                )
            }
            Self::Sha256Mismatch { expected, actual } => {
                write!(
                    f,
                    "Update SHA-256 verification failed: expected {expected}, got {actual}"
                )
            }
        }
    }
}

impl std::error::Error for UpdaterError {}

fn is_stable_semver(version: &str) -> bool {
    let mut parts = version.split('.');
    let Some(maj) = parts.next() else {
        return false;
    };
    let Some(min) = parts.next() else {
        return false;
    };
    let Some(pat) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    [maj, min, pat].iter().all(|seg| {
        !seg.is_empty()
            && seg.bytes().all(|b| b.is_ascii_digit())
            && (seg.len() == 1 || !seg.starts_with('0'))
    })
}

fn is_valid_desktop_release_tag(tag: &str, expected_version: &str) -> bool {
    let prefix = format!("v{expected_version}-desktop");
    if tag == prefix {
        return true;
    }
    let Some(attempt) = tag.strip_prefix(&format!("{prefix}.")) else {
        return false;
    };
    !attempt.is_empty() && !attempt.starts_with('0') && attempt.bytes().all(|b| b.is_ascii_digit())
}

/// Extracts the stable `X.Y.Z` version from a `vX.Y.Z-desktop[.N]` tag, returning `None` if invalid.
pub fn desktop_tag_version(tag: &str) -> Option<&str> {
    let rest = tag.strip_prefix('v')?;
    let (version, _) = rest.split_once("-desktop")?;
    (is_stable_semver(version) && is_valid_desktop_release_tag(tag, version)).then_some(version)
}

/// Strips userinfo, query strings, and fragments from a URL before placing it in diagnostics.
pub fn redact_url_for_log(raw: &str) -> String {
    let Ok(mut parsed) = Url::parse(raw) else {
        return "<invalid-url>".to_owned();
    };
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_query(None);
    parsed.set_fragment(None);
    parsed.into()
}

/// Validates that `url` is an exact immutable `vX.Y.Z-desktop[.N]` asset URL on either R2 or
/// GitHub Releases, matching its own tag's stable version and allowed asset filename suffixes.
pub fn is_allowed_immutable_asset_url(url: &str) -> bool {
    let Some(rest) = url
        .strip_prefix(DESKTOP_R2_DOWNLOADS_PREFIX)
        .or_else(|| url.strip_prefix(DESKTOP_RELEASES_DOWNLOAD_PREFIX))
    else {
        return false;
    };
    let Some((tag, _)) = rest.split_once('/') else {
        return false;
    };
    let Some(version) = desktop_tag_version(tag) else {
        return false;
    };
    is_allowed_update_asset_url(url, version, false)
}

/// Validates that a release download URL targets Open Artifacts' immutable `vX.Y.Z-desktop[.N]`
/// asset path on Cloudflare R2 (`downloads.open-artifacts.com`) or GitHub Releases (matching
/// `apps/desktop/src/main/desktop-updater.ts`), or a local `http://127.0.0.1:<port>/` mock server
/// when `allow_loopback_http` is enabled for tests.
pub fn is_allowed_update_asset_url(url: &str, version: &str, allow_loopback_http: bool) -> bool {
    if !is_stable_semver(version) {
        return false;
    }
    if allow_loopback_http && rune_update::feed::is_loopback_http(url) {
        return true;
    }
    let Some(rest) = url
        .strip_prefix(DESKTOP_R2_DOWNLOADS_PREFIX)
        .or_else(|| url.strip_prefix(DESKTOP_RELEASES_DOWNLOAD_PREFIX))
    else {
        return false;
    };
    let Some((tag, filename)) = rest.split_once('/') else {
        return false;
    };
    if filename.is_empty()
        || filename == "."
        || filename.contains("..")
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains('?')
        || filename.contains('#')
        || filename.contains('%')
        || filename
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
        || !is_valid_desktop_release_tag(tag, version)
    {
        return false;
    }
    ALLOWED_ASSET_SUFFIXES
        .iter()
        .any(|suffix| filename == format!("Open-Artifacts-{version}-{suffix}"))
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

/// Computes lowercase hex SHA-256 of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    encode_hex_lower(&Sha256::digest(bytes))
}

/// Verifies `bytes` against an expected 64-char hex SHA-256 digest (optional `sha256:` prefix)
/// using constant-time digest comparison and `rune-update`'s `Checksum::Sha256` parser.
pub fn verify_payload_sha256(bytes: &[u8], expected: &str) -> Result<String, UpdaterError> {
    let normalized = expected
        .trim()
        .strip_prefix("sha256:")
        .unwrap_or(expected.trim());
    let expected_cs = Checksum::from_hex_sha256(normalized)
        .map_err(|e| UpdaterError::Verification(e.to_string()))?;
    let actual_bytes: [u8; 32] = Sha256::digest(bytes).into();
    let actual_hex = encode_hex_lower(&actual_bytes);
    if !ct_eq(expected_cs.as_bytes(), &actual_bytes) {
        return Err(UpdaterError::Sha256Mismatch {
            expected: expected_cs.to_hex(),
            actual: actual_hex,
        });
    }
    Ok(actual_hex)
}

/// Streams a payload through `rune-update`'s [`copy_verified`] reader, enforcing
/// [`MAX_UPDATE_PAYLOAD_BYTES`], exact byte count, and cryptographic checksum before returning.
pub fn read_verified_payload<R: Read>(
    reader: R,
    expected_size: u64,
    checksum: Checksum,
    on_progress: impl FnMut(u64, u64),
) -> Result<Vec<u8>, UpdaterError> {
    read_verified_payload_with_limit(
        reader,
        expected_size,
        MAX_UPDATE_PAYLOAD_BYTES,
        checksum,
        on_progress,
    )
}

/// Same as [`read_verified_payload`] with an explicit byte cap (also used by unit tests).
pub fn read_verified_payload_with_limit<R: Read>(
    reader: R,
    expected_size: u64,
    max_bytes: u64,
    checksum: Checksum,
    on_progress: impl FnMut(u64, u64),
) -> Result<Vec<u8>, UpdaterError> {
    if expected_size == 0 {
        return Err(UpdaterError::Verification(
            "Update payload size must be non-zero".into(),
        ));
    }
    if expected_size > max_bytes {
        return Err(UpdaterError::PayloadTooLarge {
            size: expected_size,
            max: max_bytes,
        });
    }
    let mut buf = Vec::new();
    let bounded = reader.take(max_bytes.saturating_add(1));
    copy_verified(bounded, &mut buf, expected_size, checksum, on_progress)
        .map_err(map_update_err)?;
    if (buf.len() as u64) > max_bytes {
        return Err(UpdaterError::PayloadTooLarge {
            size: buf.len() as u64,
            max: max_bytes,
        });
    }
    Ok(buf)
}

fn map_update_err(err: UpdateError) -> UpdaterError {
    match err.kind() {
        rune_update::model::UpdateErrorKind::Verification(_)
        | rune_update::model::UpdateErrorKind::Format(_)
        | rune_update::model::UpdateErrorKind::DowngradeRejected { .. }
        | rune_update::model::UpdateErrorKind::EquivocationRejected { .. } => {
            UpdaterError::Verification(err.to_string())
        }
        _ => UpdaterError::Transport(err.to_string()),
    }
}

pub fn current_target_platform() -> TargetPlatform {
    let os = TargetOs::current().unwrap_or(TargetOs::Linux);
    let arch = TargetArch::current().unwrap_or(TargetArch::X86_64);
    let install = match os {
        TargetOs::Macos => InstallKind::MacosApp,
        TargetOs::Windows => InstallKind::WindowsBundle,
        TargetOs::Linux => InstallKind::Linux(LinuxPkgKind::AppImage),
    };
    TargetPlatform { os, arch, install }
}

/// Stateful auto-updater coordinator driven by `rune_update::machine` + `ElectronYamlFeed`.
pub struct DesktopUpdateController {
    current_version: String,
    platform: TargetPlatform,
    feed: ElectronYamlFeed,
    cache: ManifestCache,
    machine_state: MachineState,
    next_waiter: u64,
    allow_loopback_http: bool,
    max_payload_bytes: u64,
    staged: Option<StagedUpdate>,
    last_percent: u8,
}

impl DesktopUpdateController {
    pub fn new(
        current_version: impl Into<String>,
        feed_base_url: impl Into<String>,
        platform: TargetPlatform,
        allow_loopback_http: bool,
    ) -> Self {
        let current = current_version.into();
        let (state, _effects) = machine::transition(
            &machine::init(),
            MachineEvent::Started {
                current: current.clone(),
                persisted: None,
                external: true,
            },
        );
        Self {
            current_version: current,
            platform,
            feed: ElectronYamlFeed::new(feed_base_url),
            cache: ManifestCache::new(),
            machine_state: state,
            next_waiter: 1,
            allow_loopback_http,
            max_payload_bytes: MAX_UPDATE_PAYLOAD_BYTES,
            staged: None,
            last_percent: 0,
        }
    }

    pub fn with_max_payload_bytes(mut self, max_bytes: u64) -> Self {
        self.max_payload_bytes = max_bytes;
        self
    }

    pub fn production(current_version: impl Into<String>) -> Self {
        Self::new(
            current_version,
            DESKTOP_UPDATE_FEED_URL,
            current_target_platform(),
            false,
        )
    }

    pub fn machine_view(&self) -> View {
        machine::view(&self.machine_state)
    }

    pub fn staged_update(&self) -> Option<&StagedUpdate> {
        self.staged.as_ref()
    }

    /// Maps `rune_update::machine::View` cleanly onto the titlebar `UpdateBannerState`.
    pub fn banner_state(&self) -> UpdateBannerState {
        match self.machine_view() {
            View::Checking => UpdateBannerState::Checking,
            View::Downloading(version) => UpdateBannerState::Downloading {
                version,
                percent: self.last_percent,
            },
            View::Ready(version) | View::Installed(version) => UpdateBannerState::Ready { version },
            View::Error(message) => UpdateBannerState::Error { message },
            _ => UpdateBannerState::Idle,
        }
    }

    /// Checks the configured `ElectronYamlFeed` over `UreqTransport`, downloads any verified
    /// newer release, verifies both the YAML SHA-512 and optional pinned SHA-256 digest, and
    /// transitions `rune_update::machine` to `View::Ready(version)`.
    pub fn check_and_stage_default(
        &mut self,
        expected_sha256: Option<&str>,
    ) -> Result<UpdateCheckOutcome, UpdaterError> {
        let transport = UreqTransport::new();
        self.check_and_stage_with_transport(&transport, expected_sha256)
    }

    /// Reads the feed manifest and returns a newer stable version. Downloads no payload.
    pub fn check_only(&self, transport: &dyn Transport) -> Result<Option<String>, UpdaterError> {
        Ok(self.offer(transport)?.map(|offer| offer.version))
    }

    /// Like [`Self::check_only`], with what a download needs.
    pub fn offer(&self, transport: &dyn Transport) -> Result<Option<UpdateOffer>, UpdaterError> {
        let ctx = CheckCtx {
            transport,
            platform: self.platform,
            current_version: &self.current_version,
            installed_sha256: None,
            build_channel: BuildChannel::Stable,
            feed_channel: "stable",
            rollout_bucket: 0,
            preferred_targets: &[self.platform.target_key()],
            cache: None,
        };
        match self.feed.check(&ctx).map_err(map_update_err)? {
            FeedOutcome::UpToDate
            | FeedOutcome::NotModified
            | FeedOutcome::RolloutDeferred { .. } => Ok(None),
            FeedOutcome::NoTarget => Err(UpdaterError::Verification(
                "No release for this platform".into(),
            )),
            FeedOutcome::Available(candidate) => {
                let version = candidate.offer.version.clone();
                let payload = candidate.offer.payload.as_ref();
                self.validate_offer(&version, payload.map(|p| (p.url.as_str(), p.size)))?;
                Ok(payload.map(|p| UpdateOffer {
                    version,
                    url: p.url.clone(),
                    size: p.size,
                    checksum: p.checksum,
                }))
            }
        }
    }

    /// The checks an offered release passes before it is reported or downloaded.
    fn validate_offer(
        &self,
        version: &str,
        payload: Option<(&str, u64)>,
    ) -> Result<(), UpdaterError> {
        if !is_stable_semver(version) {
            return Err(UpdaterError::InvalidVersion(format!(
                "Non-stable update version: {version}"
            )));
        }
        let Some((url, size)) = payload else {
            return Err(UpdaterError::Verification(
                "Update feed candidate missing payload".into(),
            ));
        };
        if !is_allowed_update_asset_url(url, version, self.allow_loopback_http) {
            return Err(UpdaterError::DisallowedAssetUrl(format!(
                "Disallowed update asset URL: {}",
                redact_url_for_log(url)
            )));
        }
        if size == 0 {
            return Err(UpdaterError::Verification(
                "Update payload size must be non-zero".into(),
            ));
        }
        if size > self.max_payload_bytes {
            return Err(UpdaterError::PayloadTooLarge {
                size,
                max: self.max_payload_bytes,
            });
        }
        Ok(())
    }

    pub fn check_and_stage_with_transport(
        &mut self,
        transport: &dyn Transport,
        expected_sha256: Option<&str>,
    ) -> Result<UpdateCheckOutcome, UpdaterError> {
        let waiter = self.next_waiter;
        self.next_waiter += 1;
        let (next, _effects) =
            machine::transition(&self.machine_state, MachineEvent::CheckRequested(waiter));
        self.machine_state = next;
        let attempt = machine::active_attempt(&self.machine_state).unwrap_or(1);

        let ctx = CheckCtx {
            transport,
            platform: self.platform,
            current_version: &self.current_version,
            installed_sha256: None,
            build_channel: BuildChannel::Stable,
            feed_channel: "stable",
            rollout_bucket: 0,
            preferred_targets: &[self.platform.target_key()],
            cache: Some(&self.cache),
        };

        let outcome = match self.feed.check(&ctx) {
            Ok(outcome) => outcome,
            Err(err) => {
                let mapped = map_update_err(err);
                self.fail_check(attempt, mapped.user_message());
                return Err(mapped);
            }
        };

        let candidate = match outcome {
            FeedOutcome::UpToDate => {
                self.complete_check(attempt, None);
                return Ok(UpdateCheckOutcome::UpToDate);
            }
            FeedOutcome::NotModified => {
                self.complete_check(attempt, None);
                return Ok(UpdateCheckOutcome::NotModified);
            }
            FeedOutcome::NoTarget => {
                self.complete_check(attempt, None);
                return Ok(UpdateCheckOutcome::NoTarget);
            }
            FeedOutcome::RolloutDeferred { version } => {
                self.complete_check(attempt, None);
                return Ok(UpdateCheckOutcome::Deferred { version });
            }
            FeedOutcome::Available(cand) => *cand,
        };

        let version = candidate.offer.version.clone();
        let offered = candidate.offer.payload.as_ref();
        if let Err(err) = self.validate_offer(&version, offered.map(|p| (p.url.as_str(), p.size))) {
            self.fail_check(attempt, err.user_message());
            return Err(err);
        }
        let Some(payload) = candidate.offer.payload else {
            return Err(UpdaterError::Verification(
                "Update feed candidate missing payload".into(),
            ));
        };

        // Transition machine: Checking -> Downloading(version).
        self.last_percent = 0;
        self.complete_check(attempt, Some(Target::Restart(version.clone())));
        let stage_attempt = machine::active_attempt(&self.machine_state).unwrap_or(attempt);

        let resp = match transport.get(&HttpRequest {
            url: payload.url.clone(),
            headers: Vec::new(),
            timeout: None,
        }) {
            Ok(r) if r.status == 200 => r,
            Ok(r) => {
                let err = UpdaterError::Transport(format!(
                    "Update payload download failed with HTTP {}",
                    r.status
                ));
                self.fail_stage(stage_attempt, err.user_message());
                return Err(err);
            }
            Err(e) => {
                let err = UpdaterError::Transport(e.to_string());
                self.fail_stage(stage_attempt, err.user_message());
                return Err(err);
            }
        };

        let mut last_pct = 0u8;
        let verified_bytes = match read_verified_payload_with_limit(
            resp.body,
            payload.size,
            self.max_payload_bytes,
            payload.checksum,
            |read, total| {
                if let Some(pct) = read.saturating_mul(100).checked_div(total) {
                    last_pct = pct.min(100) as u8;
                }
            },
        ) {
            Ok(bytes) => bytes,
            Err(err) => {
                self.fail_stage(stage_attempt, err.user_message());
                return Err(err);
            }
        };
        self.last_percent = last_pct.max(100);

        let computed_sha256 = if let Some(pinned_sha256) = expected_sha256 {
            match verify_payload_sha256(&verified_bytes, pinned_sha256) {
                Ok(hex) => hex,
                Err(err) => {
                    self.fail_stage(stage_attempt, err.user_message());
                    return Err(err);
                }
            }
        } else {
            sha256_hex(&verified_bytes)
        };

        let staged = StagedUpdate {
            version,
            url: payload.url,
            byte_len: verified_bytes.len() as u64,
            sha256_hex: computed_sha256,
            feed_checksum: payload.checksum.to_tagged_string(),
            bytes: Arc::new(verified_bytes),
        };
        self.staged = Some(staged.clone());

        let (ready_state, _effects) = machine::transition(
            &self.machine_state,
            MachineEvent::StageSucceeded(stage_attempt),
        );
        self.machine_state = ready_state;

        Ok(UpdateCheckOutcome::Ready(staged))
    }

    fn complete_check(&mut self, attempt: u64, target: Option<Target>) {
        let (next, _effects) = machine::transition(
            &self.machine_state,
            MachineEvent::CheckSucceeded(attempt, target),
        );
        self.machine_state = next;
    }

    fn fail_check(&mut self, attempt: u64, message: &str) {
        let (next, _effects) = machine::transition(
            &self.machine_state,
            MachineEvent::CheckFailed(attempt, message.to_owned()),
        );
        self.machine_state = next;
    }

    fn fail_stage(&mut self, attempt: u64, message: &str) {
        let (next, _effects) = machine::transition(
            &self.machine_state,
            MachineEvent::StageFailed(attempt, message.to_owned()),
        );
        self.machine_state = next;
    }
}
