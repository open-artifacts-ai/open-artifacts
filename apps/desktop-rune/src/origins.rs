//! Security origin policy, partition naming, CSP content-origin parsing, and navigation guards.
//!
//! Direct Rust port of `packages/desktop-core/src/origins.ts` preserving byte-for-byte
//! compatibility with partition hashes (`persist:oa-<sha256[..24]>`) and fail-closed
//! navigation/window-open invariants.

use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use url::Url;

pub const PARTITION_SERVERS: &str = "persist:oa-servers";
pub const PARTITION_LOCAL_PAGES: &str = "persist:oa-local-pages";
pub const INSTANCE_PARTITION_PREFIX: &str = "persist:oa-";
pub const APP_SCHEME: &str = "app";
pub const CHROME_ORIGIN_HOST: &str = "desktop";
pub const DEEP_LINK_SCHEME: &str = "open-artifacts";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DesktopZone {
    Chrome,
    Server,
    LocalPage,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowOpenDisposition {
    Default,
    ForegroundTab,
    BackgroundTab,
    NewWindow,
    SaveToDisk,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NavigationDecision {
    Allow { reason: String, url: String },
    OpenExternal { reason: String, url: String },
    Block { reason: String },
}

#[derive(Clone, Copy, Debug, Default)]
pub struct NormalizeOriginOptions {
    pub allow_dev_http: bool,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ValidateCanonicalOriginOptions {
    pub allow_dev_http: bool,
    pub allow_bare_host: bool,
}

#[derive(Clone, Debug)]
pub struct NavigationInput<'a> {
    pub source_zone: DesktopZone,
    pub target_url: &'a str,
    pub allowed_instance_origins: &'a [String],
    /// Exact content origins declared by this workspace document's `shellCsp`, for subframes only.
    pub allowed_content_origins: &'a [String],
    pub allow_dev_http: bool,
    pub local_preview_origin: Option<&'a str>,
    /// Must be `true` for main-frame navigations; `false` fails closed on external links.
    pub is_main_frame: bool,
    /// `true` when handling an HTTP/client redirect.
    pub is_redirect: bool,
}

#[derive(Clone, Debug)]
pub struct WindowOpenInput<'a> {
    pub target_url: &'a str,
    pub allow_dev_http: bool,
    pub disposition: Option<WindowOpenDisposition>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OriginError(pub String);

impl std::fmt::Display for OriginError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for OriginError {}

fn has_control_char(s: &str) -> bool {
    s.bytes().any(|b| b <= 0x1f || b == 0x7f)
}

fn is_loopback_host(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "[::1]"
    )
}

fn is_blocked_scheme(scheme: &str) -> bool {
    matches!(
        scheme,
        "file" | "javascript" | "data" | "blob" | "vbscript" | "chrome" | "devtools"
    )
}

fn parse_safe_url(raw: &str) -> Option<Url> {
    if raw.is_empty() || has_control_char(raw) {
        return None;
    }
    Url::parse(raw).ok()
}

fn is_allowed_http_url(url: &Url, allow_dev_http: bool) -> bool {
    match url.scheme() {
        "https" => true,
        "http" if allow_dev_http => url.host_str().is_some_and(is_loopback_host),
        _ => false,
    }
}

fn is_loopback_preview_origin(url: &Url) -> bool {
    url.scheme() == "http"
        && url.origin().is_tuple()
        && url.host_str().is_some_and(is_loopback_host)
        && url.username().is_empty()
        && url.password().is_none()
}

fn url_origin_string(url: &Url) -> Option<String> {
    let origin = url.origin();
    if !origin.is_tuple() {
        return None;
    }
    Some(origin.ascii_serialization())
}

fn has_valid_dns_labels(hostname: &str) -> bool {
    if hostname.starts_with('[') && hostname.ends_with(']') {
        return true;
    }
    hostname.split('.').all(|label| {
        !label.is_empty() && label.len() <= 63 && !label.starts_with('-') && !label.ends_with('-')
    })
}

fn is_ipv4_dotted(hostname: &str) -> bool {
    let parts: Vec<&str> = hostname.split('.').collect();
    parts.len() == 4
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 3 && p.bytes().all(|b| b.is_ascii_digit()))
}

fn extract_raw_host(candidate: &str) -> String {
    let after_scheme = candidate
        .find("://")
        .map_or(candidate, |idx| &candidate[idx + 3..]);
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let without_userinfo = authority
        .rsplit_once('@')
        .map_or(authority, |(_, right)| right);
    if without_userinfo.starts_with('[') {
        if let Some(close_idx) = without_userinfo.find(']') {
            return without_userinfo[..=close_idx].to_ascii_lowercase();
        }
        return without_userinfo.to_ascii_lowercase();
    }
    without_userinfo
        .split(':')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// Validates and normalizes an Open Artifacts instance URL to its canonical origin.
/// Enforces HTTPS in production; allows loopback HTTP only when `allow_dev_http` is true.
pub fn normalize_instance_origin(
    raw: &str,
    opts: NormalizeOriginOptions,
) -> Result<String, OriginError> {
    let url =
        parse_safe_url(raw.trim()).ok_or_else(|| OriginError("Invalid instance URL".into()))?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(OriginError(
            "Instance URL must not contain credentials".into(),
        ));
    }
    if !is_allowed_http_url(&url, opts.allow_dev_http) {
        return Err(OriginError(format!(
            "Disallowed instance URL protocol or host: {}:",
            url.scheme()
        )));
    }
    let Some(host) = url.host_str() else {
        return Err(OriginError(
            "Instance URL must include a valid hostname".into(),
        ));
    };
    if host.is_empty() {
        return Err(OriginError(
            "Instance URL must include a valid hostname".into(),
        ));
    }
    url_origin_string(&url)
        .ok_or_else(|| OriginError("Instance URL must include a valid hostname".into()))
}

/// Strict canonical origin validator for adding or registering Desktop instances (#4283).
/// Rejects non-root paths, query strings, fragments, numeric IPv4 aliases, and bare
/// single-label hostnames outside loopback dev mode.
pub fn validate_canonical_instance_origin(
    raw: &str,
    opts: ValidateCanonicalOriginOptions,
) -> Result<String, OriginError> {
    if raw.is_empty() || has_control_char(raw) {
        return Err(OriginError("Invalid instance origin".into()));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OriginError("Invalid instance origin".into()));
    }
    let candidate = if opts.allow_bare_host && !trimmed.contains("://") {
        format!("https://{trimmed}")
    } else {
        trimmed.to_owned()
    };
    let url =
        parse_safe_url(&candidate).ok_or_else(|| OriginError("Invalid instance URL".into()))?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(OriginError(
            "Instance URL must not contain credentials".into(),
        ));
    }
    if !is_allowed_http_url(&url, opts.allow_dev_http) {
        return Err(OriginError(format!(
            "Disallowed instance URL protocol or host: {}:",
            url.scheme()
        )));
    }
    let host = url
        .host_str()
        .ok_or_else(|| OriginError("Instance URL must include a valid hostname".into()))?;
    let origin = url_origin_string(&url)
        .ok_or_else(|| OriginError("Instance URL must include a valid hostname".into()))?;

    let raw_host = extract_raw_host(&candidate);
    if is_ipv4_dotted(host) && raw_host != host {
        return Err(OriginError(
            "Instance hostname must not use numeric IPv4 aliases".into(),
        ));
    }
    let is_loopback = is_loopback_host(host);
    if !is_loopback && !host.contains('.') {
        return Err(OriginError(
            "Instance hostname must include a domain".into(),
        ));
    }
    if !has_valid_dns_labels(host) {
        return Err(OriginError(
            "Instance hostname contains an invalid domain label".into(),
        ));
    }
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err(OriginError(
            "Instance origin must not include a path, query string, or fragment".into(),
        ));
    }
    Ok(origin)
}

/// Deterministic isolated session partition per canonical instance origin (#4283).
/// Matches `packages/desktop-core/src/origins.ts`: `persist:oa-${sha256(origin)[..24]}`.
pub fn partition_for_instance_origin(
    origin: &str,
    opts: NormalizeOriginOptions,
) -> Result<String, OriginError> {
    let normalized = normalize_instance_origin(origin, opts)?;
    let mut hasher = Sha256::new();
    hasher.update(normalized.as_bytes());
    let digest = hasher.finalize();
    let mut hex_prefix = String::with_capacity(24);
    for byte in &digest[..12] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex_prefix, "{byte:02x}");
    }
    Ok(format!("{INSTANCE_PARTITION_PREFIX}{hex_prefix}"))
}

/// Deterministic 16-byte UUID v5-like identifier derived from canonical instance origin,
/// used for macOS `WKWebsiteDataStore(forIdentifier:)` and Windows WebView2 user-data folders.
pub fn storage_uuid_for_origin(
    origin: &str,
    opts: NormalizeOriginOptions,
) -> Result<[u8; 16], OriginError> {
    let normalized = normalize_instance_origin(origin, opts)?;
    let mut hasher = Sha256::new();
    hasher.update(b"open-artifacts-webview-partition-v1:");
    hasher.update(normalized.as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    // Set RFC 4122 version 5 and variant bits.
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(bytes)
}

pub fn is_server_partition(partition: Option<&str>) -> bool {
    let Some(p) = partition else {
        return false;
    };
    if p == PARTITION_SERVERS {
        return true;
    }
    let Some(suffix) = p.strip_prefix(INSTANCE_PARTITION_PREFIX) else {
        return false;
    };
    suffix.len() == 24
        && suffix
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_opaque_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// OS keychain key scoped strictly to an opaque instance ID (#4283).
pub fn origin_token_key(instance_id: &str) -> Result<String, OriginError> {
    if !is_valid_opaque_id(instance_id) {
        return Err(OriginError("Invalid instanceId for token storage".into()));
    }
    Ok(format!("instance_{instance_id}_session_token"))
}

/// Strictly asserts that an OAuth sign-in callback's origin matches the target instance origin.
pub fn assert_oauth_callback_origin_match(
    expected_origin: &str,
    callback_origin: &str,
    opts: NormalizeOriginOptions,
) -> Result<String, OriginError> {
    let expected = normalize_instance_origin(expected_origin, opts)?;
    let actual = normalize_instance_origin(callback_origin, opts)?;
    if expected != actual {
        return Err(OriginError(format!(
            "OAuth callback origin mismatch: expected {expected}, got {actual}"
        )));
    }
    Ok(expected)
}

fn content_origin(raw: &str, allow_dev_http: bool) -> Option<String> {
    // Match `origins.ts:291`: /^https?:\/\/([a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?\/?$/i
    // Never turn paths, backslashes, wildcards, credentials, or malformed ports into origin grants.
    if raw.contains('\\') || raw.bytes().any(|b| b.is_ascii_whitespace()) {
        return None;
    }
    let lower = raw.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))?;
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    if authority.is_empty() || authority.contains(['/', '\\', '?', '#', '@', '*']) {
        return None;
    }
    let (host_part, port_part) = if authority.starts_with('[') {
        let close = authority.find(']')?;
        let host = &authority[..=close];
        if host.len() <= 2
            || !host[1..close]
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':')
        {
            return None;
        }
        let tail = &authority[close + 1..];
        let port = if tail.is_empty() {
            None
        } else {
            Some(tail.strip_prefix(':')?)
        };
        (host, port)
    } else {
        let (host, port) = match authority.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        };
        if host.is_empty()
            || !host
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
        {
            return None;
        }
        (host, port)
    };
    if let Some(port) = port_part
        && (port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let url = parse_safe_url(raw)?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let host = url.host_str()?;
    let dev_content = allow_dev_http && url.scheme() == "http" && host.ends_with(".localhost");
    if !is_allowed_http_url(&url, allow_dev_http) && !dev_content {
        return None;
    }
    if host_part != host {
        return None;
    }
    if !has_valid_dns_labels(host) {
        return None;
    }
    url_origin_string(&url)
}

/// Reads the concrete sandboxed artifact content host (e.g. `https://<slug>.open-artifacts.page`)
/// emitted by the server's `shellCsp`. Multiple policies or ambiguous origins fail closed.
pub fn content_origins_from_csp(policy: &str, opts: NormalizeOriginOptions) -> Vec<String> {
    if policy.contains(',') {
        return Vec::new();
    }
    let mut sources: HashMap<String, HashSet<String>> = HashMap::new();
    for directive in policy.split(';') {
        let mut parts = directive.split_whitespace();
        let Some(key) = parts.next() else {
            continue;
        };
        let name = key.to_ascii_lowercase();
        if name != "frame-src" && name != "connect-src" {
            continue;
        }
        if sources.contains_key(&name) {
            return Vec::new();
        }
        let mut origins = HashSet::new();
        for token in parts {
            if let Some(origin) = content_origin(token, opts.allow_dev_http) {
                origins.insert(origin);
            }
        }
        sources.insert(name, origins);
    }

    let connections = sources.get("connect-src");
    let candidates: Vec<String> = sources
        .get("frame-src")
        .into_iter()
        .flatten()
        .filter(|origin| connections.is_none_or(|c| c.contains(origin.as_str())))
        .cloned()
        .collect();
    if candidates.len() == 1 {
        candidates
    } else {
        Vec::new()
    }
}

/// Decides how the native WebView host handles any navigation or redirect for a trust zone.
pub fn decide_navigation(input: &NavigationInput<'_>) -> NavigationDecision {
    let Some(url) = parse_safe_url(input.target_url.trim()) else {
        return NavigationDecision::Block {
            reason: "invalid_url".into(),
        };
    };
    if !url.username().is_empty() || url.password().is_some() {
        return NavigationDecision::Block {
            reason: "credentials_disallowed".into(),
        };
    }
    let scheme = url.scheme().to_ascii_lowercase();
    if is_blocked_scheme(&scheme) {
        return NavigationDecision::Block {
            reason: format!("blocked_scheme:{scheme}:"),
        };
    }

    let opts = NormalizeOriginOptions {
        allow_dev_http: input.allow_dev_http,
    };
    let mut allowed_origins = HashSet::new();
    for origin in input.allowed_instance_origins {
        if let Ok(normalized) = normalize_instance_origin(origin, opts) {
            allowed_origins.insert(normalized);
        }
    }

    match input.source_zone {
        DesktopZone::Chrome => {
            if scheme == APP_SCHEME {
                if url
                    .host_str()
                    .is_some_and(|h| h.eq_ignore_ascii_case(CHROME_ORIGIN_HOST))
                    && url.port().is_none()
                    && url.username().is_empty()
                    && url.password().is_none()
                {
                    return NavigationDecision::Allow {
                        reason: "chrome_app_route".into(),
                        url: url.as_str().to_owned(),
                    };
                }
                return NavigationDecision::Block {
                    reason: "chrome_unpinned_app_host".into(),
                };
            }
            if input.is_redirect {
                return NavigationDecision::Block {
                    reason: "redirect_off_allowed_origin".into(),
                };
            }
            if !input.is_main_frame {
                return NavigationDecision::Block {
                    reason: "chrome_subframe_external_blocked".into(),
                };
            }
            if is_allowed_http_url(&url, input.allow_dev_http) {
                return NavigationDecision::OpenExternal {
                    reason: "chrome_external_link".into(),
                    url: url.as_str().to_owned(),
                };
            }
            NavigationDecision::Block {
                reason: "chrome_disallowed_scheme".into(),
            }
        }
        DesktopZone::Server => {
            let origin = url_origin_string(&url);
            let content_frame = !input.is_main_frame
                && origin.as_ref().is_some_and(|o| {
                    input.allowed_content_origins.iter().any(|allowed| {
                        content_origin(allowed, input.allow_dev_http).as_deref() == Some(o.as_str())
                    })
                });
            if is_allowed_http_url(&url, input.allow_dev_http) || content_frame {
                if origin
                    .as_ref()
                    .is_some_and(|o| allowed_origins.contains(o.as_str()))
                {
                    return NavigationDecision::Allow {
                        reason: "server_allowed_instance".into(),
                        url: url.as_str().to_owned(),
                    };
                }
                if content_frame {
                    return NavigationDecision::Allow {
                        reason: "server_allowed_content_subframe".into(),
                        url: url.as_str().to_owned(),
                    };
                }
                if input.is_redirect {
                    return NavigationDecision::Block {
                        reason: "redirect_off_allowed_origin".into(),
                    };
                }
                if !input.is_main_frame {
                    return NavigationDecision::Block {
                        reason: "server_subframe_external_blocked".into(),
                    };
                }
                return NavigationDecision::OpenExternal {
                    reason: "server_external_link".into(),
                    url: url.as_str().to_owned(),
                };
            }
            NavigationDecision::Block {
                reason: "server_disallowed_scheme".into(),
            }
        }
        DesktopZone::LocalPage => {
            let origin = url_origin_string(&url);
            if origin
                .as_ref()
                .is_some_and(|o| allowed_origins.contains(o.as_str()))
            {
                return NavigationDecision::Block {
                    reason: "local_page_cannot_target_instance".into(),
                };
            }
            if let Some(preview_raw) = input.local_preview_origin
                && let Some(preview_url) = parse_safe_url(preview_raw.trim())
                && is_loopback_preview_origin(&preview_url)
                && let (Some(preview_origin), Some(target_origin)) =
                    (url_origin_string(&preview_url), origin)
                && !allowed_origins.contains(preview_origin.as_str())
                && target_origin == preview_origin
            {
                return NavigationDecision::Allow {
                    reason: "local_preview_origin".into(),
                    url: url.as_str().to_owned(),
                };
            }
            NavigationDecision::Block {
                reason: "local_page_navigation_blocked".into(),
            }
        }
    }
}

/// Decides `NewWindowRequested` / `WKUIDelegate::createWebView`: never spawns popups;
/// fails closed unless `disposition` is an explicit new-tab/window disposition for safe HTTP(S).
pub fn decide_window_open(input: &WindowOpenInput<'_>) -> NavigationDecision {
    let allowed_disp = matches!(
        input.disposition,
        Some(
            WindowOpenDisposition::ForegroundTab
                | WindowOpenDisposition::BackgroundTab
                | WindowOpenDisposition::NewWindow
        )
    );
    if !allowed_disp {
        return NavigationDecision::Block {
            reason: "window_open_disallowed_disposition".into(),
        };
    }
    let Some(url) = parse_safe_url(input.target_url.trim()) else {
        return NavigationDecision::Block {
            reason: "invalid_url".into(),
        };
    };
    if !url.username().is_empty() || url.password().is_some() {
        return NavigationDecision::Block {
            reason: "credentials_disallowed".into(),
        };
    }
    let scheme = url.scheme().to_ascii_lowercase();
    if is_blocked_scheme(&scheme) {
        return NavigationDecision::Block {
            reason: format!("blocked_scheme:{scheme}:"),
        };
    }
    if is_allowed_http_url(&url, input.allow_dev_http) {
        return NavigationDecision::OpenExternal {
            reason: "external_browser".into(),
            url: url.as_str().to_owned(),
        };
    }
    NavigationDecision::Block {
        reason: "disallowed_scheme".into(),
    }
}

pub fn host_of_origin(origin: &str) -> String {
    Url::parse(origin)
        .ok()
        .map(|u| match (u.host_str(), u.port()) {
            (Some(h), Some(p)) => format!("{h}:{p}"),
            (Some(h), None) => h.to_owned(),
            _ => origin.to_owned(),
        })
        .unwrap_or_else(|| origin.to_owned())
}
