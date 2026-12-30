//! The `Workspace address` field, ported from `workspace-address.ts`.

pub const PROD_HOSTED_DOMAIN: &str = "open-artifacts.app";
pub const STAGING_HOSTED_DOMAIN: &str = "open-artifacts-staging.app";
const BAD_ADDRESS: &str = "Enter a workspace slug (like acme) or a valid HTTPS domain.";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Address {
    Empty,
    /// The normalized HTTPS origin.
    Valid(String),
    Invalid(&'static str),
}

/// Resolves the active hosted base domain strictly from `OA_DESKTOP_ENV`.
/// Only the exact string `"staging"` opts into staging; every other value
/// (unset, empty, padded, `"production"`, arbitrary strings) defaults strictly
/// to `"open-artifacts.app"`.
pub fn hosted_domain_for_env(raw: Option<&str>) -> &'static str {
    if raw == Some("staging") {
        STAGING_HOSTED_DOMAIN
    } else {
        PROD_HOSTED_DOMAIN
    }
}

/// Reads `OA_DESKTOP_ENV` from the current process environment.
pub fn active_hosted_domain() -> &'static str {
    hosted_domain_for_env(std::env::var("OA_DESKTOP_ENV").ok().as_deref())
}

fn normalize_hosted_domain(hosted_domain: &str) -> &'static str {
    if hosted_domain == STAGING_HOSTED_DOMAIN {
        STAGING_HOSTED_DOMAIN
    } else {
        PROD_HOSTED_DOMAIN
    }
}

fn is_label(label: &str) -> bool {
    (1..=63).contains(&label.len())
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_domain(host: &str) -> bool {
    host.len() <= 253
        && host.rsplit_once('.').is_some_and(|(rest, tld)| {
            tld.len() >= 2
                && tld.bytes().all(|b| b.is_ascii_lowercase())
                && rest.split('.').all(is_label)
        })
}

pub fn resolve(raw: &str) -> Address {
    resolve_with_domain(raw, active_hosted_domain())
}

pub fn resolve_with_domain(raw: &str, hosted_domain: &str) -> Address {
    let base = normalize_hosted_domain(hosted_domain);
    let lower = raw.trim().to_lowercase();
    if lower.is_empty() {
        return Address::Empty;
    }
    if lower.starts_with("http://") {
        return Address::Invalid("Workspace address must use HTTPS.");
    }
    if lower.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Address::Invalid(BAD_ADDRESS);
    }
    let bare = lower.strip_prefix("https://");
    let has_scheme = bare.is_some();
    let host = bare.unwrap_or(&lower).split('/').next().unwrap_or("");
    if host.is_empty() {
        return Address::Invalid(BAD_ADDRESS);
    }
    if !has_scheme && !host.contains('.') {
        return if is_label(host) {
            Address::Valid(format!("https://{host}.{base}"))
        } else {
            Address::Invalid("Slugs can use lowercase letters, numbers, and hyphens.")
        };
    }
    if host == STAGING_HOSTED_DOMAIN && base == STAGING_HOSTED_DOMAIN {
        return Address::Invalid(
            "Include your workspace name before .open-artifacts-staging.app (for example: acme).",
        );
    }
    if host == PROD_HOSTED_DOMAIN {
        return Address::Invalid(
            "Include your workspace name before .open-artifacts.app (for example: acme).",
        );
    }
    if is_domain(host) {
        Address::Valid(format!("https://{host}"))
    } else {
        Address::Invalid(BAD_ADDRESS)
    }
}

/// How a saved origin reads in the field: the slug for a hosted workspace, else the host.
pub fn saved_input(origin: &str) -> String {
    saved_input_with_domain(origin, active_hosted_domain())
}

pub fn saved_input_with_domain(origin: &str, hosted_domain: &str) -> String {
    let base = normalize_hosted_domain(hosted_domain);
    let Some(host) = origin.strip_prefix("https://") else {
        return String::new();
    };
    let host = host.trim_end_matches('/').to_lowercase();
    let suffix = format!(".{base}");
    if let Some(slug) = host.strip_suffix(&suffix)
        && is_label(slug)
    {
        return slug.to_owned();
    }
    if host != base && host != PROD_HOSTED_DOMAIN && is_domain(&host) {
        host
    } else {
        String::new()
    }
}
