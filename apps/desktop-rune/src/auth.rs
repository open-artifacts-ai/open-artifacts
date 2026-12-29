//! System-browser OAuth sign-in handoff, S256 PKCE generation, ephemeral `127.0.0.1`
//! loopback callback listener, strict deep-link callback binding, and token exchange.
//!
//! Direct Rust port of `packages/desktop-core/src/auth-handoff.ts` and
//! `apps/desktop/src/main/oauth-loopback.ts`.
//!
//! Security invariants:
//! - Fresh OS CSPRNG bytes (`rune_rand::fill_os_random`) for every verifier (32 B) and state (24 B).
//! - Constant-time state comparison; forged/mismatched callbacks never tear down the active listener
//!   and never overwrite an existing instance or origin.
//! - Single-use pending state tracked in a bounded FIFO consumed-state registry (`MAX_CONSUMED_STATES`)
//!   with explicit expiry (`DEFAULT_AUTH_TTL_MS = 5 min`).
//! - Origin binding via `assert_oauth_callback_origin_match` prevents cross-origin callback confusion.
//! - Token exchange disables redirects (`rune_http::Client` never auto-follows 3xx) and strictly
//!   validates host-only `__Host-oa_session` web cookies.
//! - User-facing copy (`AuthError::user_message`) never exposes protocol jargon (`"S256"` / `"PKCE"`).

use std::collections::{HashSet, VecDeque};
use std::fmt;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rune_base64::URL_SAFE_NO_PAD;
use rune_http::{Client, ClientConfig, Request};
use sha2::{Digest, Sha256};
use url::Url;

use crate::credentials::SessionSecret;
use crate::origins::{
    DEEP_LINK_SCHEME, NormalizeOriginOptions, ValidateCanonicalOriginOptions,
    assert_oauth_callback_origin_match, normalize_instance_origin,
    validate_canonical_instance_origin,
};

pub const DEFAULT_AUTH_TTL_MS: u64 = 5 * 60 * 1000;
const CALLBACK_PATH: &str = "/auth/callback";
const AUTHORIZE_PATH: &str = "/auth/desktop/authorize";
const DESKTOP_TOKEN_PATH: &str = "/auth/desktop/token";
const MIN_LOOPBACK_PORT: u16 = 1024;
const VERIFIER_BYTES: usize = 32;
const STATE_BYTES: usize = 24;
const MAX_URL_LENGTH: usize = 2048;
const MAX_HEADER_LINE_BYTES: usize = 8192;
const MAX_HEADER_LINES: usize = 64;
const MAX_CONSUMED_STATES: usize = 10_000;
const MAX_TOKEN_RESPONSE_BYTES: usize = 64 * 1024;
const MAX_COOKIE_VALUE_LENGTH: usize = 2048;
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(5);

pub const DESKTOP_FOCUS_DEEP_LINK: &str = "open-artifacts://focus";
const REDIRECT_SCRIPT: &str = "try{window.location.replace(\"open-artifacts://focus\");}catch{}";
// SHA-256 of REDIRECT_SCRIPT above (verified in unit tests).
const BASE_STATIC_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SUCCESS_STATIC_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-Wog99B+lQQW65v2LSCieAjOJYWwoyyN+YEg/4CgnbSU='; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const STATIC_PAGE_STYLE: &str = ":root{color-scheme:light;--bg:#eef0f3;--surface:#fff;--border:#bec4cd;--border-strong:#848b95;--text:#15181c;--text-2:#454c56;--muted:#5f6670;--accent:#2350d0;--shadow:0 1px 0 rgba(20,24,30,.04),0 0 0 1px var(--border)}@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#131518;--surface:#1c1f23;--border:#3b414a;--border-strong:#676e78;--text:#e9ebee;--text-2:#b7bdc6;--muted:#9097a1;--accent:#7f9cff;--shadow:0 0 0 1px var(--border)}}*{box-sizing:border-box}html,body{margin:0}body{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px 16px;background:var(--bg);color:var(--text);font:400 14px/1.5 ui-sans-serif,system-ui,-apple-system,\"Segoe UI\",sans-serif;-webkit-font-smoothing:antialiased}main{width:100%;max-width:420px;background:var(--surface);border-radius:8px;box-shadow:var(--shadow);padding:28px;text-align:center}h1{margin:0 0 8px;font-size:20px;line-height:1.25;font-weight:600;letter-spacing:-.02em}p{margin:0 0 20px;color:var(--text-2)}a.btn{display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 16px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text);font:inherit;font-size:14px;font-weight:500;line-height:1;text-decoration:none}a.btn:hover{border-color:var(--border-strong)}a.btn.primary{background:var(--text);border-color:var(--text);color:var(--surface)}a.btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.foot{margin:16px 0 0;font-size:12px;color:var(--muted)}@media (max-width:480px){main{padding:20px}a.btn{width:100%}}";

fn static_success_html() -> String {
    format!(
        "<!DOCTYPE html>\n\
<html lang=\"en\">\n\
<head>\n\
<meta charset=\"utf-8\">\n\
<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
<meta name=\"robots\" content=\"noindex, nofollow\">\n\
<meta name=\"referrer\" content=\"no-referrer\">\n\
<title>Open Artifacts Desktop</title>\n\
<noscript><meta http-equiv=\"refresh\" content=\"0;url={DESKTOP_FOCUS_DEEP_LINK}\"></noscript>\n\
<style>{STATIC_PAGE_STYLE}</style>\n\
</head>\n\
<body>\n\
<main>\n\
<h1>Sign-in complete</h1>\n\
<p>Returning you to Open Artifacts Desktop. If the app does not open, use the button below.</p>\n\
<a class=\"btn primary\" href=\"{DESKTOP_FOCUS_DEEP_LINK}\">Open Open Artifacts</a>\n\
<p class=\"foot\">You can close this browser tab once the app is open.</p>\n\
</main>\n\
<script>{REDIRECT_SCRIPT}</script>\n\
</body>\n\
</html>"
    )
}

fn static_error_html() -> String {
    format!(
        "<!DOCTYPE html>\n\
<html lang=\"en\">\n\
<head>\n\
<meta charset=\"utf-8\">\n\
<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
<meta name=\"robots\" content=\"noindex, nofollow\">\n\
<meta name=\"referrer\" content=\"no-referrer\">\n\
<title>Open Artifacts Desktop</title>\n\
<style>{STATIC_PAGE_STYLE}</style>\n\
</head>\n\
<body>\n\
<main>\n\
<h1>Sign-in could not be completed</h1>\n\
<p>Return to Open Artifacts Desktop to try again.</p>\n\
<a class=\"btn\" href=\"{DESKTOP_FOCUS_DEEP_LINK}\">Open Open Artifacts</a>\n\
</main>\n\
</body>\n\
</html>"
    )
}

fn has_control_char(s: &str) -> bool {
    s.bytes().any(|b| b <= 0x1f || b == 0x7f)
}

fn is_safe_code(code: &str) -> bool {
    !code.is_empty()
        && code.len() <= 512
        && code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'-'))
}

fn is_safe_error_code(err: &str) -> bool {
    !err.is_empty() && err.len() <= 64 && err.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
}

fn is_valid_handoff_code(code: &str) -> bool {
    (32..=128).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn is_valid_token_id(id: &str) -> bool {
    id.len() == 16
        && id.bytes().all(|b| {
            matches!(
                b,
                b'1'..=b'9'
                    | b'A'..=b'H'
                    | b'J'..=b'N'
                    | b'P'..=b'Z'
                    | b'a'..=b'k'
                    | b'm'..=b'z'
            )
        })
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

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Bounded FIFO single-use state registry preventing callback replay across sessions.
#[derive(Clone, Debug, Default)]
pub struct ConsumedStateRegistry {
    order: VecDeque<String>,
    set: HashSet<String>,
}

impl ConsumedStateRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn contains(&self, state: &str) -> bool {
        self.set.contains(state)
    }

    pub fn mark_consumed(&mut self, state: &str) {
        if self.set.contains(state) {
            return;
        }
        if self.set.len() >= MAX_CONSUMED_STATES
            && let Some(oldest) = self.order.pop_front()
        {
            self.set.remove(&oldest);
        }
        let owned = state.to_owned();
        self.order.push_back(owned.clone());
        self.set.insert(owned);
    }

    pub fn len(&self) -> usize {
        self.set.len()
    }

    pub fn is_empty(&self) -> bool {
        self.set.is_empty()
    }
}

/// Single-use browser sign-in handoff (`code_verifier` is redacted from `Debug` output).
#[derive(Clone, PartialEq, Eq)]
pub struct AuthHandoff {
    pub instance_origin: String,
    pub redirect_uri: String,
    pub authorize_url: String,
    pub code_verifier: String,
    pub code_challenge: String,
    pub state: String,
    pub expires_at: u64,
}

impl fmt::Debug for AuthHandoff {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthHandoff")
            .field("instance_origin", &self.instance_origin)
            .field("redirect_uri", &self.redirect_uri)
            .field("code_verifier", &"<redacted>")
            .field("code_challenge", &self.code_challenge)
            .field("state", &"<redacted>")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// Active pending sign-in tracked by [`crate::state::AppState`] until consumed, expired, or cancelled.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingAuthSession {
    pub handoff: AuthHandoff,
    pub target_instance_id: Option<String>,
    pub allow_dev_http: bool,
}

/// Verified single-use authorization code ready for `POST /auth/desktop/token`.
#[derive(Clone, PartialEq, Eq)]
pub struct VerifiedAuthCode {
    pub instance_origin: String,
    pub redirect_uri: String,
    pub code: String,
    pub code_verifier: String,
}

impl fmt::Debug for VerifiedAuthCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VerifiedAuthCode")
            .field("instance_origin", &self.instance_origin)
            .field("redirect_uri", &self.redirect_uri)
            .field("code", &"<redacted>")
            .field("code_verifier", &"<redacted>")
            .finish()
    }
}

/// Validated Web -> Desktop single-use onboarding handoff deep link (`#5851` / `#5898`).
///
/// Format: `open-artifacts://handoff?origin=<https-origin>&code=<single-use-code>`.
/// The single-use `code` is redacted from `Debug` output.
#[derive(Clone, PartialEq, Eq)]
pub struct DesktopHandoffLink {
    pub origin: String,
    pub code: String,
}

impl fmt::Debug for DesktopHandoffLink {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DesktopHandoffLink")
            .field("origin", &self.origin)
            .field("code", &"<redacted>")
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuthError {
    InvalidOrigin(String),
    InvalidRedirectUri(String),
    InvalidTtl,
    EntropyFailed(String),
    NoPendingSignIn,
    InvalidCallback,
    InvalidHandoff,
    UntrustedHandoffOrigin { origin: String },
    HandoffBlocked,
    Expired,
    Replayed,
    StateMismatch,
    OriginMismatch { expected: String, actual: String },
    Denied(String),
    InvalidCode,
    Cancelled,
    Timeout,
    LoopbackBindFailed(String),
    ExchangeFailed(String),
}

impl AuthError {
    /// Calm, human-readable UI error copy containing zero protocol jargon.
    pub fn user_message(&self) -> &'static str {
        match self {
            Self::InvalidOrigin(_) => "Enter a valid workspace address and try again.",
            Self::InvalidRedirectUri(_) | Self::InvalidTtl | Self::LoopbackBindFailed(_) => {
                "Could not start browser sign-in on this computer. Try again."
            }
            Self::EntropyFailed(_) => "Could not start secure sign-in. Try again.",
            Self::NoPendingSignIn => {
                "No sign-in is waiting right now. Start sign-in from Open Artifacts first."
            }
            Self::InvalidCallback | Self::InvalidCode => {
                "The browser sign-in response was incomplete. Try signing in again."
            }
            Self::InvalidHandoff => {
                "That sign-in link was incomplete or invalid. Open Desktop from your browser again."
            }
            Self::UntrustedHandoffOrigin { .. } => {
                "Confirm this workspace address before signing in."
            }
            Self::HandoffBlocked => {
                "That sign-in link is for a different workspace and was blocked."
            }
            Self::Expired | Self::Timeout => {
                "Sign-in timed out before completing. Start sign-in again."
            }
            Self::Replayed => "That sign-in link was already used. Start a new sign-in.",
            Self::StateMismatch => {
                "That sign-in link did not match the active request and was ignored."
            }
            Self::OriginMismatch { .. } => {
                "That sign-in response was for a different workspace and was rejected."
            }
            Self::Denied(_) => "Sign-in was cancelled in the browser.",
            Self::Cancelled => "Sign-in was cancelled.",
            Self::ExchangeFailed(_) => {
                "Could not finish connecting to your workspace. Check your connection and try again."
            }
        }
    }
}

impl fmt::Display for AuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidOrigin(m)
            | Self::InvalidRedirectUri(m)
            | Self::EntropyFailed(m)
            | Self::LoopbackBindFailed(m)
            | Self::ExchangeFailed(m) => f.write_str(m),
            Self::InvalidTtl => f.write_str("Auth handoff TTL must be positive"),
            Self::NoPendingSignIn => f.write_str("No pending sign-in session"),
            Self::InvalidCallback => f.write_str("Invalid sign-in callback URL"),
            Self::InvalidHandoff => f.write_str("Invalid desktop onboarding handoff link"),
            Self::UntrustedHandoffOrigin { origin } => {
                write!(
                    f,
                    "Untrusted handoff origin requires confirmation: {origin}"
                )
            }
            Self::HandoffBlocked => {
                f.write_str("Handoff link blocked for active signed-in workspace")
            }
            Self::Expired => f.write_str("Sign-in session expired"),
            Self::Replayed => f.write_str("Sign-in state already consumed"),
            Self::StateMismatch => f.write_str("Sign-in callback state mismatch"),
            Self::OriginMismatch { expected, actual } => {
                write!(
                    f,
                    "Sign-in callback origin mismatch: expected {expected}, got {actual}"
                )
            }
            Self::Denied(code) => write!(f, "Sign-in denied: {code}"),
            Self::InvalidCode => f.write_str("Invalid authorization code"),
            Self::Cancelled => f.write_str("Sign-in cancelled"),
            Self::Timeout => f.write_str("Sign-in timed out"),
        }
    }
}

impl std::error::Error for AuthError {}

/// Strictly validates a Web -> Desktop single-use onboarding handoff deep link (`#5851` / `#5898`):
/// `open-artifacts://handoff?origin=<https-origin>&code=<single-use-code>`.
///
/// Mirrors `parseDesktopHandoffLink` in `packages/desktop-core/src/workspace-link.ts`:
/// - Rejects control characters, URL fragments, backslashes, credentials, non-root paths,
///   duplicate or unexpected query parameters, malformed codes, and non-HTTPS origins
///   (loopback HTTP is permitted only when `allow_dev_http` is true).
pub fn parse_desktop_handoff_link(
    raw: &str,
    allow_dev_http: bool,
) -> Result<DesktopHandoffLink, AuthError> {
    if raw.is_empty() || raw.len() > MAX_URL_LENGTH || has_control_char(raw) || raw.contains('#') {
        return Err(AuthError::InvalidHandoff);
    }
    let parsed = Url::parse(raw).map_err(|_| AuthError::InvalidHandoff)?;
    if !parsed.scheme().eq_ignore_ascii_case(DEEP_LINK_SCHEME)
        || !parsed
            .host_str()
            .is_some_and(|h| h.eq_ignore_ascii_case("handoff"))
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
        || (parsed.path() != "" && parsed.path() != "/")
        || parsed.query().is_none()
        || parsed.fragment().is_some()
    {
        return Err(AuthError::InvalidHandoff);
    }

    let mut origin_val: Option<String> = None;
    let mut code_val: Option<String> = None;
    let mut count = 0usize;
    for (k, v) in parsed.query_pairs() {
        count += 1;
        match k.as_ref() {
            "origin" if origin_val.is_none() => origin_val = Some(v.into_owned()),
            "code" if code_val.is_none() => code_val = Some(v.into_owned()),
            _ => return Err(AuthError::InvalidHandoff),
        }
    }
    if count != 2 {
        return Err(AuthError::InvalidHandoff);
    }

    let raw_origin = origin_val.ok_or(AuthError::InvalidHandoff)?;
    let code = code_val.ok_or(AuthError::InvalidHandoff)?;
    if raw_origin.is_empty()
        || has_control_char(&raw_origin)
        || raw_origin.trim() != raw_origin
        || raw_origin.contains('\\')
        || !is_valid_handoff_code(&code)
    {
        return Err(AuthError::InvalidHandoff);
    }

    let parsed_origin = Url::parse(&raw_origin).map_err(|_| AuthError::InvalidHandoff)?;
    if !parsed_origin.username().is_empty()
        || parsed_origin.password().is_some()
        || parsed_origin.query().is_some()
        || parsed_origin.fragment().is_some()
        || (parsed_origin.path() != "/" && !parsed_origin.path().is_empty())
    {
        return Err(AuthError::InvalidHandoff);
    }

    let origin = validate_canonical_instance_origin(
        &raw_origin,
        ValidateCanonicalOriginOptions {
            allow_dev_http,
            allow_bare_host: false,
        },
    )
    .map_err(|_| AuthError::InvalidHandoff)?;

    Ok(DesktopHandoffLink { origin, code })
}

/// Validates an OAuth redirect URI: either exact `open-artifacts://auth/callback`
/// or `http://127.0.0.1:<port>/auth/callback` with an ephemeral port (`>= 1024`).
pub fn validate_redirect_uri(raw: &str) -> Result<Url, AuthError> {
    if raw.is_empty() || has_control_char(raw) {
        return Err(AuthError::InvalidRedirectUri("Invalid redirect URI".into()));
    }
    let url = Url::parse(raw)
        .map_err(|_| AuthError::InvalidRedirectUri("Malformed redirect URI".into()))?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(AuthError::InvalidRedirectUri(
            "Redirect URI must not include credentials, query, or fragment".into(),
        ));
    }

    if url.scheme().eq_ignore_ascii_case(DEEP_LINK_SCHEME) {
        if url.host_str() != Some("auth") || url.path() != "/callback" || url.port().is_some() {
            return Err(AuthError::InvalidRedirectUri(format!(
                "Custom-scheme redirect URI must be {DEEP_LINK_SCHEME}://auth/callback"
            )));
        }
        return Ok(url);
    }

    if url.scheme() == "http" {
        if url.host_str() != Some("127.0.0.1") {
            return Err(AuthError::InvalidRedirectUri(
                "HTTP redirect URI must use 127.0.0.1 loopback".into(),
            ));
        }
        let Some(port) = url.port() else {
            return Err(AuthError::InvalidRedirectUri(
                "Loopback redirect URI must specify an ephemeral port".into(),
            ));
        };
        if port < MIN_LOOPBACK_PORT {
            return Err(AuthError::InvalidRedirectUri(
                "Loopback redirect URI port must be >= 1024".into(),
            ));
        }
        if url.path() != CALLBACK_PATH {
            return Err(AuthError::InvalidRedirectUri(format!(
                "Loopback redirect URI path must be {CALLBACK_PATH}"
            )));
        }
        return Ok(url);
    }

    Err(AuthError::InvalidRedirectUri(format!(
        "Disallowed redirect URI scheme: {}",
        url.scheme()
    )))
}

fn same_callback_endpoint(expected: &Url, actual: &Url) -> bool {
    actual.scheme().eq_ignore_ascii_case(expected.scheme())
        && actual.host_str() == expected.host_str()
        && actual.port() == expected.port()
        && actual.path() == expected.path()
}

/// Computes the S256 challenge (`base64url_nopad(SHA-256(verifier))`).
pub fn compute_s256_challenge(code_verifier: &str) -> String {
    let digest = Sha256::digest(code_verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

/// Creates a single-use browser sign-in handoff backed by OS CSPRNG entropy.
pub fn create_auth_handoff(
    instance_origin: &str,
    redirect_uri: &str,
    allow_dev_http: bool,
    now_ms: u64,
    ttl_ms: u64,
) -> Result<AuthHandoff, AuthError> {
    let mut verifier_bytes = [0u8; VERIFIER_BYTES];
    let mut state_bytes = [0u8; STATE_BYTES];
    rune_rand::fill_os_random(&mut verifier_bytes)
        .map_err(|e| AuthError::EntropyFailed(format!("{e:?}")))?;
    rune_rand::fill_os_random(&mut state_bytes)
        .map_err(|e| AuthError::EntropyFailed(format!("{e:?}")))?;
    create_auth_handoff_with_bytes(
        instance_origin,
        redirect_uri,
        allow_dev_http,
        now_ms,
        ttl_ms,
        verifier_bytes,
        state_bytes,
    )
}

/// Deterministic constructor for unit tests with caller-supplied entropy bytes.
pub fn create_auth_handoff_with_bytes(
    instance_origin: &str,
    redirect_uri: &str,
    allow_dev_http: bool,
    now_ms: u64,
    ttl_ms: u64,
    verifier_bytes: [u8; VERIFIER_BYTES],
    state_bytes: [u8; STATE_BYTES],
) -> Result<AuthHandoff, AuthError> {
    if ttl_ms == 0 {
        return Err(AuthError::InvalidTtl);
    }
    let normalized =
        normalize_instance_origin(instance_origin, NormalizeOriginOptions { allow_dev_http })
            .map_err(|e| AuthError::InvalidOrigin(e.0))?;
    let redirect = validate_redirect_uri(redirect_uri)?;

    let code_verifier = URL_SAFE_NO_PAD.encode(verifier_bytes);
    let code_challenge = compute_s256_challenge(&code_verifier);
    let state = URL_SAFE_NO_PAD.encode(state_bytes);

    let mut authorize = Url::parse(&normalized)
        .and_then(|base| base.join(AUTHORIZE_PATH))
        .map_err(|e| AuthError::InvalidOrigin(e.to_string()))?;
    authorize
        .query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("code_challenge", &code_challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", &state)
        .append_pair("redirect_uri", redirect.as_str());

    Ok(AuthHandoff {
        instance_origin: normalized,
        redirect_uri: redirect.to_string(),
        authorize_url: authorize.to_string(),
        code_verifier,
        code_challenge,
        state,
        expires_at: now_ms.saturating_add(ttl_ms),
    })
}

/// Validates and consumes a browser sign-in callback URL once.
///
/// Enforces:
/// 1. Single-use state replay rejection (`ConsumedStateRegistry`)
/// 2. Expiry (`now_ms <= handoff.expires_at`)
/// 3. Exact callback endpoint match (no credentials, no control chars)
/// 4. Constant-time `state` equality (mismatch NEVER burns the pending state!)
/// 5. Origin binding via `assert_oauth_callback_origin_match` whenever an `origin` query param
///    or explicit `callback_origin_hint` is present (zero silent arbitrary-origin overwrite!)
/// 6. Immediate single-use state consumption upon state + origin match
/// 7. Safe error/code validation.
pub fn complete_auth_callback(
    handoff: &AuthHandoff,
    callback_url: &str,
    callback_origin_hint: Option<&str>,
    now_ms: u64,
    allow_dev_http: bool,
    consumed: &mut ConsumedStateRegistry,
) -> Result<VerifiedAuthCode, AuthError> {
    if consumed.contains(&handoff.state) {
        return Err(AuthError::Replayed);
    }
    if now_ms > handoff.expires_at {
        return Err(AuthError::Expired);
    }
    if callback_url.is_empty() || has_control_char(callback_url) {
        return Err(AuthError::InvalidCallback);
    }

    let parsed = Url::parse(callback_url).map_err(|_| AuthError::InvalidCallback)?;
    let expected = Url::parse(&handoff.redirect_uri).map_err(|_| AuthError::InvalidCallback)?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || !same_callback_endpoint(&expected, &parsed)
    {
        return Err(AuthError::InvalidCallback);
    }

    let mut state: Option<String> = None;
    let mut code: Option<String> = None;
    let mut error: Option<String> = None;
    let mut query_origin: Option<String> = None;
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "state" if state.is_none() => state = Some(v.into_owned()),
            "code" if code.is_none() => code = Some(v.into_owned()),
            "error" if error.is_none() => error = Some(v.into_owned()),
            "origin" | "instance_origin" if query_origin.is_none() => {
                query_origin = Some(v.into_owned());
            }
            _ => {}
        }
    }

    let Some(actual_state) = state.as_deref() else {
        return Err(AuthError::StateMismatch);
    };
    if actual_state.is_empty() || !ct_eq(actual_state.as_bytes(), handoff.state.as_bytes()) {
        return Err(AuthError::StateMismatch);
    }

    // Verify origin binding before consuming state or trusting any callback parameters.
    let opts = NormalizeOriginOptions { allow_dev_http };
    for raw_origin in [query_origin.as_deref(), callback_origin_hint]
        .into_iter()
        .flatten()
    {
        if assert_oauth_callback_origin_match(&handoff.instance_origin, raw_origin, opts).is_err() {
            return Err(AuthError::OriginMismatch {
                expected: handoff.instance_origin.clone(),
                actual: raw_origin.to_owned(),
            });
        }
    }

    // Burn state immediately on match before inspecting error or code.
    consumed.mark_consumed(&handoff.state);

    if let Some(raw_err) = error {
        let safe = if is_safe_error_code(&raw_err) {
            raw_err
        } else {
            "unknown_error".into()
        };
        return Err(AuthError::Denied(safe));
    }

    let Some(auth_code) = code else {
        return Err(AuthError::InvalidCode);
    };
    if !is_safe_code(&auth_code) {
        return Err(AuthError::InvalidCode);
    }

    Ok(VerifiedAuthCode {
        instance_origin: handoff.instance_origin.clone(),
        redirect_uri: handoff.redirect_uri.clone(),
        code: auth_code,
        code_verifier: handoff.code_verifier.clone(),
    })
}

/// Thread-safe handle that cancels a live [`LoopbackOAuthServer`] immediately without sleeping.
#[derive(Clone, Debug)]
pub struct LoopbackCancelHandle {
    local_addr: SocketAddr,
    cancelled: Arc<AtomicBool>,
}

impl LoopbackCancelHandle {
    pub fn cancel(&self) {
        if !self.cancelled.swap(true, Ordering::AcqRel) {
            // Wake blocking `accept()` immediately with a loopback connect.
            let _ = TcpStream::connect_timeout(&self.local_addr, Duration::from_millis(200));
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

/// Ephemeral `127.0.0.1:0` loopback HTTP callback server for desktop browser sign-in.
///
/// Uses blocking `TcpListener::accept` + one-shot self-connect wake-up on `cancel()` so shutdown
/// and testing require zero sleeps.
pub struct LoopbackOAuthServer {
    pub handoff: AuthHandoff,
    local_addr: SocketAddr,
    cancelled: Arc<AtomicBool>,
    rx: mpsc::Receiver<Result<VerifiedAuthCode, AuthError>>,
    worker: Option<JoinHandle<()>>,
}

impl LoopbackOAuthServer {
    pub fn start(
        instance_origin: &str,
        allow_dev_http: bool,
        ttl_ms: u64,
        consumed: Arc<Mutex<ConsumedStateRegistry>>,
    ) -> Result<Self, AuthError> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| AuthError::LoopbackBindFailed(e.to_string()))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| AuthError::LoopbackBindFailed(e.to_string()))?;
        if local_addr.port() < MIN_LOOPBACK_PORT {
            return Err(AuthError::LoopbackBindFailed(
                "Bound loopback port below 1024".into(),
            ));
        }

        let redirect_uri = format!("http://127.0.0.1:{}{CALLBACK_PATH}", local_addr.port());
        let handoff = create_auth_handoff(
            instance_origin,
            &redirect_uri,
            allow_dev_http,
            now_unix_ms(),
            ttl_ms,
        )?;

        let cancelled = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel();
        let worker_handoff = handoff.clone();
        let worker_cancelled = Arc::clone(&cancelled);
        let bound_port = local_addr.port();

        let worker = thread::Builder::new()
            .name("oa-oauth-loopback".into())
            .spawn(move || {
                loopback_accept_loop(
                    listener,
                    bound_port,
                    worker_handoff,
                    allow_dev_http,
                    consumed,
                    worker_cancelled,
                    tx,
                );
            })
            .map_err(|e| AuthError::LoopbackBindFailed(e.to_string()))?;

        Ok(Self {
            handoff,
            local_addr,
            cancelled,
            rx,
            worker: Some(worker),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn authorize_url(&self) -> &str {
        &self.handoff.authorize_url
    }

    pub fn redirect_uri(&self) -> &str {
        &self.handoff.redirect_uri
    }

    pub fn state(&self) -> &str {
        &self.handoff.state
    }

    /// Returns a cloneable cancellation handle that wakes and stops this loopback server
    /// immediately from the UI thread (e.g. when the user clicks Cancel or starts a new sign-in).
    pub fn cancel_handle(&self) -> LoopbackCancelHandle {
        LoopbackCancelHandle {
            local_addr: self.local_addr,
            cancelled: Arc::clone(&self.cancelled),
        }
    }

    /// Waits for a single verified callback (or error) up to `timeout`, then tears down the socket.
    pub fn wait_for_callback(mut self, timeout: Duration) -> Result<VerifiedAuthCode, AuthError> {
        let outcome = match self.rx.recv_timeout(timeout) {
            Ok(res) => res,
            Err(mpsc::RecvTimeoutError::Timeout) => Err(AuthError::Timeout),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(AuthError::Cancelled),
        };
        self.cancel();
        outcome
    }

    /// Cancels the loopback listener immediately without sleeping.
    pub fn cancel(&mut self) {
        if !self.cancelled.swap(true, Ordering::AcqRel) {
            // Wake blocking `accept()` immediately with a loopback connect.
            let _ = TcpStream::connect_timeout(&self.local_addr, Duration::from_millis(200));
        }
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for LoopbackOAuthServer {
    fn drop(&mut self) {
        self.cancel();
    }
}

fn send_http_response(
    stream: &mut TcpStream,
    status_line: &str,
    content_type: &str,
    csp: &str,
    extra_header: Option<&str>,
    body: &str,
) {
    let extra = extra_header.map(|h| format!("{h}\r\n")).unwrap_or_default();
    let response = format!(
        "HTTP/1.1 {status_line}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store, no-cache, must-revalidate\r\n\
         Content-Security-Policy: {csp}\r\n\
         X-Frame-Options: DENY\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Referrer-Policy: no-referrer\r\n\
         {extra}\
         Connection: close\r\n\
         \r\n\
         {body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn read_http_request_target(
    stream: &TcpStream,
) -> Result<(String, String), (&'static str, &'static str)> {
    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    let mut total_read = 0usize;
    loop {
        let mut chunk = [0u8; 1];
        match std::io::Read::read(&mut reader, &mut chunk) {
            Ok(0) => break,
            Ok(_) => {
                total_read += 1;
                if total_read > MAX_HEADER_LINE_BYTES {
                    return Err(("414 URI Too Long", "URI Too Long"));
                }
                request_line.push(chunk[0] as char);
                if request_line.ends_with('\n') {
                    break;
                }
            }
            Err(_) => return Err(("400 Bad Request", "Bad Request")),
        }
    }
    let trimmed = request_line.trim_end_matches(['\r', '\n']);
    let mut parts = trimmed.split(' ');
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    let version = parts.next().unwrap_or("");
    if method.is_empty()
        || target.is_empty()
        || !version.starts_with("HTTP/1.")
        || parts.next().is_some()
    {
        return Err(("400 Bad Request", "Bad Request"));
    }
    // Drain request headers cleanly up to CRLFCRLF so browsers never see RST on response.
    // Strictly cap each read via `.take(MAX_HEADER_LINE_BYTES + 1)` so an unbounded line
    // without `\n` cannot trigger unbounded heap allocation.
    let mut header_count = 0usize;
    let mut line_bytes = Vec::new();
    loop {
        line_bytes.clear();
        if header_count >= MAX_HEADER_LINES {
            return Err(("431 Request Header Fields Too Large", "Headers Too Large"));
        }
        let read_res = std::io::Read::take(&mut reader, (MAX_HEADER_LINE_BYTES + 1) as u64)
            .read_until(b'\n', &mut line_bytes);
        match read_res {
            Ok(0) => break,
            Ok(n) if n > MAX_HEADER_LINE_BYTES => {
                return Err(("431 Request Header Fields Too Large", "Header Too Large"));
            }
            Ok(_) => {
                header_count += 1;
                if line_bytes == b"\r\n" || line_bytes == b"\n" {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    Ok((method.to_owned(), target.to_owned()))
}

fn loopback_accept_loop(
    listener: TcpListener,
    bound_port: u16,
    handoff: AuthHandoff,
    allow_dev_http: bool,
    consumed: Arc<Mutex<ConsumedStateRegistry>>,
    cancelled: Arc<AtomicBool>,
    tx: mpsc::Sender<Result<VerifiedAuthCode, AuthError>>,
) {
    for incoming in listener.incoming() {
        if cancelled.load(Ordering::Acquire) {
            let _ = tx.send(Err(AuthError::Cancelled));
            return;
        }
        let Ok(mut stream) = incoming else {
            continue;
        };
        if cancelled.load(Ordering::Acquire) {
            let _ = tx.send(Err(AuthError::Cancelled));
            return;
        }
        let Ok(peer) = stream.peer_addr() else {
            continue;
        };
        if !peer.ip().is_loopback() {
            send_http_response(
                &mut stream,
                "403 Forbidden",
                "text/plain; charset=utf-8",
                BASE_STATIC_CSP,
                None,
                "Forbidden",
            );
            continue;
        }
        let _ = stream.set_read_timeout(Some(CONNECTION_TIMEOUT));
        let _ = stream.set_write_timeout(Some(CONNECTION_TIMEOUT));

        let (method, raw_target) = match read_http_request_target(&stream) {
            Ok(pair) => pair,
            Err((status, body)) => {
                send_http_response(
                    &mut stream,
                    status,
                    "text/plain; charset=utf-8",
                    BASE_STATIC_CSP,
                    None,
                    body,
                );
                continue;
            }
        };

        if method != "GET" {
            send_http_response(
                &mut stream,
                "405 Method Not Allowed",
                "text/plain; charset=utf-8",
                BASE_STATIC_CSP,
                Some("Allow: GET"),
                "Method Not Allowed",
            );
            continue;
        }
        if raw_target.len() > MAX_URL_LENGTH {
            send_http_response(
                &mut stream,
                "414 URI Too Long",
                "text/plain; charset=utf-8",
                BASE_STATIC_CSP,
                None,
                "URI Too Long",
            );
            continue;
        }
        if !raw_target.starts_with('/') || has_control_char(&raw_target) {
            send_http_response(
                &mut stream,
                "400 Bad Request",
                "text/plain; charset=utf-8",
                BASE_STATIC_CSP,
                None,
                "Bad Request",
            );
            continue;
        }

        // Construct full URL strictly from the bound loopback socket so Host header spoofing is impossible.
        let full_url = format!("http://127.0.0.1:{bound_port}{raw_target}");
        let Ok(parsed) = Url::parse(&full_url) else {
            send_http_response(
                &mut stream,
                "400 Bad Request",
                "text/plain; charset=utf-8",
                BASE_STATIC_CSP,
                None,
                "Bad Request",
            );
            continue;
        };
        if parsed.path() != CALLBACK_PATH {
            send_http_response(
                &mut stream,
                "404 Not Found",
                "text/plain; charset=utf-8",
                BASE_STATIC_CSP,
                None,
                "Not Found",
            );
            continue;
        }

        let outcome = {
            let mut reg = consumed.lock().unwrap_or_else(|e| e.into_inner());
            complete_auth_callback(
                &handoff,
                &full_url,
                None,
                now_unix_ms(),
                allow_dev_http,
                &mut reg,
            )
        };

        // Forged, malformed, or mismatched-origin requests MUST NOT tear down the live loopback listener.
        if matches!(
            outcome,
            Err(AuthError::InvalidCallback
                | AuthError::StateMismatch
                | AuthError::OriginMismatch { .. })
        ) {
            let err_html = static_error_html();
            send_http_response(
                &mut stream,
                "400 Bad Request",
                "text/html; charset=utf-8",
                BASE_STATIC_CSP,
                None,
                &err_html,
            );
            continue;
        }

        let (status, csp, html) = if outcome.is_ok() {
            ("200 OK", SUCCESS_STATIC_CSP, static_success_html())
        } else {
            ("400 Bad Request", BASE_STATIC_CSP, static_error_html())
        };
        send_http_response(
            &mut stream,
            status,
            "text/html; charset=utf-8",
            csp,
            None,
            &html,
        );
        let _ = tx.send(outcome);
        return;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CookieSameSite {
    Lax,
    Strict,
    None,
}

/// Strictly validated interactive web session cookie emitted by `POST /auth/desktop/token`.
#[derive(Clone, PartialEq, Eq)]
pub struct DesktopWebSessionCookie {
    pub name: String,
    pub value: String,
    pub path: String,
    pub http_only: bool,
    pub secure: bool,
    pub same_site: CookieSameSite,
    pub max_age_seconds: Option<u64>,
}

impl fmt::Debug for DesktopWebSessionCookie {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DesktopWebSessionCookie")
            .field("name", &self.name)
            .field("value", &"<redacted>")
            .field("path", &self.path)
            .field("http_only", &self.http_only)
            .field("secure", &self.secure)
            .field("same_site", &self.same_site)
            .field("max_age_seconds", &self.max_age_seconds)
            .finish()
    }
}

/// Result of exchanging a verified authorization code with `POST /auth/desktop/token`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenExchangeResult {
    pub instance_origin: String,
    pub session_token: SessionSecret,
    pub token_id: Option<String>,
    pub web_session_cookie: Option<DesktopWebSessionCookie>,
}

/// Strictly parses `Set-Cookie` headers from `POST /auth/desktop/token`, enforcing host-only
/// semantics (rejecting `Domain=`), `HttpOnly`, `Path=/`, `Secure` for `__Host-oa_session`,
/// and rejecting expired or malformed cookies.
pub fn parse_desktop_web_session_cookie(
    set_cookie_headers: &[String],
    instance_origin: &str,
    allow_dev_http: bool,
) -> Option<DesktopWebSessionCookie> {
    let parsed_origin = Url::parse(instance_origin).ok()?;
    let expected_name = match parsed_origin.scheme() {
        "https" => "__Host-oa_session",
        "http"
            if allow_dev_http
                && parsed_origin
                    .host_str()
                    .is_some_and(|h| matches!(h, "127.0.0.1" | "localhost" | "[::1]")) =>
        {
            "oa_session"
        }
        _ => return None,
    };

    for raw in set_cookie_headers {
        let mut parts = raw.split(';').map(str::trim);
        let first = parts.next().unwrap_or("");
        let Some((name, value)) = first.split_once('=') else {
            continue;
        };
        let name = name.trim();
        let value = value.trim();
        if name != expected_name
            || value.is_empty()
            || value.len() > MAX_COOKIE_VALUE_LENGTH
            || has_control_char(value)
        {
            continue;
        }

        let mut http_only = false;
        let mut secure = false;
        let mut path: Option<String> = None;
        let mut has_domain = false;
        let mut same_site = CookieSameSite::Lax;
        let mut max_age_seconds: Option<u64> = None;
        let mut invalid = false;

        for attr in parts {
            if attr.is_empty() {
                continue;
            }
            let (attr_name, attr_val) = match attr.split_once('=') {
                Some((k, v)) => (k.trim().to_ascii_lowercase(), v.trim()),
                None => (attr.to_ascii_lowercase(), ""),
            };
            match attr_name.as_str() {
                "httponly" => http_only = true,
                "secure" => secure = true,
                "domain" => has_domain = true,
                "path" => path = Some(attr_val.to_owned()),
                "samesite" => match attr_val.to_ascii_lowercase().as_str() {
                    "lax" => same_site = CookieSameSite::Lax,
                    "strict" => same_site = CookieSameSite::Strict,
                    "none" => same_site = CookieSameSite::None,
                    _ => invalid = true,
                },
                "max-age" => match attr_val.parse::<i64>() {
                    Ok(n) if n > 0 => max_age_seconds = Some(n as u64),
                    _ => invalid = true,
                },
                _ => {}
            }
        }

        if invalid || has_domain || !http_only || path.as_deref() != Some("/") {
            continue;
        }
        if expected_name == "__Host-oa_session" && !secure {
            continue;
        }
        if same_site == CookieSameSite::None && !secure {
            continue;
        }

        return Some(DesktopWebSessionCookie {
            name: expected_name.to_owned(),
            value: value.to_owned(),
            path: "/".into(),
            http_only: true,
            secure,
            same_site,
            max_age_seconds,
        });
    }

    None
}

fn desktop_os_token() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "darwin"
    }
    #[cfg(target_os = "windows")]
    {
        "win32"
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        "linux"
    }
}

fn handoff_os_token() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        "linux"
    }
}

fn parse_token_exchange_response(
    response: rune_http::Response,
    normalized_origin: String,
    allow_dev_http: bool,
) -> Result<TokenExchangeResult, AuthError> {
    let status = response.status();
    if (300..400).contains(&status) {
        return Err(AuthError::ExchangeFailed(format!(
            "Refused redirect during token exchange ({status})"
        )));
    }
    if !(200..300).contains(&status) {
        return Err(AuthError::ExchangeFailed(format!(
            "Token exchange rejected with status {status}"
        )));
    }

    let set_cookies: Vec<String> = response
        .headers()
        .get_all("set-cookie")
        .map(str::to_owned)
        .collect();
    let raw_bytes = response
        .read_to_end_limited(MAX_TOKEN_RESPONSE_BYTES)
        .map_err(|e| AuthError::ExchangeFailed(format!("Failed to read token response: {e}")))?;

    let payload: serde_json::Value = serde_json::from_slice(&raw_bytes)
        .map_err(|_| AuthError::ExchangeFailed("Token exchange returned invalid JSON".into()))?;
    let Some(obj) = payload.as_object() else {
        return Err(AuthError::ExchangeFailed(
            "Token exchange returned non-object payload".into(),
        ));
    };

    let raw_token = obj
        .get("session_token")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            obj.get("access_token")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| {
            AuthError::ExchangeFailed("Token exchange returned no session token".into())
        })?;

    let session_token =
        SessionSecret::new(raw_token).map_err(|e| AuthError::ExchangeFailed(e.to_string()))?;
    let token_id = obj
        .get("token_id")
        .and_then(serde_json::Value::as_str)
        .filter(|id| is_valid_token_id(id))
        .map(str::to_owned);
    let web_session_cookie =
        parse_desktop_web_session_cookie(&set_cookies, &normalized_origin, allow_dev_http);

    Ok(TokenExchangeResult {
        instance_origin: normalized_origin,
        session_token,
        token_id,
        web_session_cookie,
    })
}

/// Exchanges a verified authorization code + verifier for a desktop session token via
/// `POST <origin>/auth/desktop/token`. Never follows HTTP redirects so code/verifier never leak.
pub fn exchange_desktop_auth_code(
    client: &Client,
    verified: &VerifiedAuthCode,
    allow_dev_http: bool,
) -> Result<TokenExchangeResult, AuthError> {
    let normalized = normalize_instance_origin(
        &verified.instance_origin,
        NormalizeOriginOptions { allow_dev_http },
    )
    .map_err(|e| AuthError::InvalidOrigin(e.0))?;

    let code = verified.code.trim();
    let verifier = verified.code_verifier.trim();
    let redirect_uri = verified.redirect_uri.trim();
    if code.is_empty() || verifier.is_empty() || redirect_uri.is_empty() {
        return Err(AuthError::ExchangeFailed(
            "Missing desktop token exchange parameters".into(),
        ));
    }

    let mut form_serializer = url::form_urlencoded::Serializer::new(String::new());
    form_serializer
        .append_pair("grant_type", "authorization_code")
        .append_pair("os", desktop_os_token())
        .append_pair("code", code)
        .append_pair("code_verifier", verifier)
        .append_pair("redirect_uri", redirect_uri);
    let form_body = form_serializer.finish();

    let token_url = format!("{normalized}{DESKTOP_TOKEN_PATH}");
    let request = Request::post(&token_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(15))
        .body(form_body.into_bytes());

    let response = client
        .send(&request)
        .map_err(|e| AuthError::ExchangeFailed(format!("Token request failed: {e}")))?;

    parse_token_exchange_response(response, normalized, allow_dev_http)
}

/// Exchanges a single-use `open-artifacts://handoff` onboarding code (`grant_type=handoff_code`,
/// `#5851` / `#5898`) via `POST <origin>/auth/desktop/token`. Never follows HTTP redirects.
pub fn exchange_desktop_handoff_code(
    client: &Client,
    link: &DesktopHandoffLink,
    allow_dev_http: bool,
) -> Result<TokenExchangeResult, AuthError> {
    let normalized = validate_canonical_instance_origin(
        &link.origin,
        ValidateCanonicalOriginOptions {
            allow_dev_http,
            allow_bare_host: false,
        },
    )
    .map_err(|e| AuthError::InvalidOrigin(e.0))?;
    if !is_valid_handoff_code(&link.code) {
        return Err(AuthError::InvalidHandoff);
    }

    let mut form_serializer = url::form_urlencoded::Serializer::new(String::new());
    form_serializer
        .append_pair("grant_type", "handoff_code")
        .append_pair("code", &link.code)
        .append_pair("os", handoff_os_token())
        .append_pair("bus_machine_label", "Open Artifacts Desktop");
    let form_body = form_serializer.finish();

    let token_url = format!("{normalized}{DESKTOP_TOKEN_PATH}");
    let request = Request::post(&token_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(15))
        .body(form_body.into_bytes());

    let response = client
        .send(&request)
        .map_err(|e| AuthError::ExchangeFailed(format!("Handoff token request failed: {e}")))?;

    parse_token_exchange_response(response, normalized, allow_dev_http)
}

/// Exact native OS confirmation prompt for untrusted `open-artifacts://handoff` origins,
/// matching shipped Electron `confirmHandoffOrigin` (`apps/desktop/src/main/electron-main.ts`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HandoffConfirmPrompt {
    pub title: &'static str,
    pub message: String,
    pub detail: String,
    pub buttons: [&'static str; 2],
    pub default_button_index: usize,
    pub cancel_button_index: usize,
}

/// Builds the canonical native OS confirmation prompt for an unrecognized handoff `origin`.
/// Always presents `["Cancel", "Sign in"]` defaulting to index `0` (`Cancel`).
pub fn build_handoff_confirm_prompt(origin: &str) -> HandoffConfirmPrompt {
    HandoffConfirmPrompt {
        title: "Open Artifacts",
        message: format!("Sign in to {origin}?"),
        detail: format!(
            "Open Artifacts Desktop was asked to sign in to {origin} and connect this computer. Only continue if you clicked Open in Desktop from your own workspace."
        ),
        buttons: ["Cancel", "Sign in"],
        default_button_index: 0,
        cancel_button_index: 0,
    }
}

/// Native OS dialog adapter for confirming untrusted `open-artifacts://handoff` origins.
/// Mirrors Electron's `dialog.showMessageBox` (`confirmHandoffOrigin`), failing closed (`false`)
/// whenever dismissed, cancelled, or running headless.
pub trait HandoffConfirmDialog: Send + Sync {
    fn confirm_handoff_origin(&self, origin: &str) -> bool;
}

/// Production native OS dialog adapter backed by [`rune::MessageDialog`] (`NSAlert` on macOS,
/// `TaskDialogIndirect` / `MessageBoxW` on Windows, `zenity` / `kdialog` on Linux).
#[derive(Clone, Copy, Debug, Default)]
pub struct NativeHandoffConfirmDialog;

impl NativeHandoffConfirmDialog {
    /// Builds the exact [`rune::MessageDialog`] presented for `origin`, with `"Cancel"` as the
    /// default button (`default_button_index() == Some(0)`).
    pub fn build_message_dialog(origin: &str) -> rune::MessageDialog {
        let prompt = build_handoff_confirm_prompt(origin);
        rune::MessageDialog::info(prompt.message)
            .title(prompt.title)
            .detail(prompt.detail)
            .button(rune::MessageButton::default_action(prompt.buttons[0]))
            .button(rune::MessageButton::new(prompt.buttons[1]))
    }
}

impl HandoffConfirmDialog for NativeHandoffConfirmDialog {
    fn confirm_handoff_origin(&self, origin: &str) -> bool {
        // Never spawn blocking OS alert windows during unit tests or headless CLI runs.
        if cfg!(test) || rune::is_headless() {
            return false;
        }
        let dialog = Self::build_message_dialog(origin);
        // Fail closed: ONLY an explicit click on button 1 ("Sign in") returns `true`.
        // Cancel (0), Escape/Dismissed, or headless/Unsupported all return `false`.
        matches!(dialog.try_show(), rune::MessageResult::Clicked(1))
    }
}

/// Deterministic test stub for [`HandoffConfirmDialog`].
#[derive(Clone, Copy, Debug)]
pub struct FixedHandoffConfirmDialog(pub bool);

impl HandoffConfirmDialog for FixedHandoffConfirmDialog {
    fn confirm_handoff_origin(&self, _origin: &str) -> bool {
        self.0
    }
}

/// HTTP client that speaks `https://` against the system trust store. `rune-http` never
/// follows redirects.
pub fn tls_http_client(config: ClientConfig) -> Client {
    Client::with_config(config).with_tls(std::sync::Arc::new(crate::tls::SystemTrustTls))
}

/// Builds a loopback/dev HTTP client with bounded headers and zero automatic redirects.
pub fn loopback_http_client() -> Client {
    tls_http_client(
        ClientConfig::new()
            .connect_timeout(Some(Duration::from_secs(5)))
            .header_timeout(Some(Duration::from_secs(10)))
            .timeout(Some(Duration::from_secs(15))),
    )
}
