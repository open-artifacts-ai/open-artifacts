//! The `Workspace address` field, ported from `workspace-address.ts`.

const HOSTED: &str = "open-artifacts.app";
const BAD_ADDRESS: &str = "Enter a workspace slug (like acme) or a valid HTTPS domain.";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Address {
    Empty,
    /// The normalized HTTPS origin.
    Valid(String),
    Invalid(&'static str),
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
            Address::Valid(format!("https://{host}.{HOSTED}"))
        } else {
            Address::Invalid("Slugs can use lowercase letters, numbers, and hyphens.")
        };
    }
    if host == HOSTED {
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
    let Some(host) = origin.strip_prefix("https://") else {
        return String::new();
    };
    let host = host.trim_end_matches('/').to_lowercase();
    if let Some(slug) = host.strip_suffix(".open-artifacts.app")
        && is_label(slug)
    {
        return slug.to_owned();
    }
    if host != HOSTED && is_domain(&host) {
        host
    } else {
        String::new()
    }
}
