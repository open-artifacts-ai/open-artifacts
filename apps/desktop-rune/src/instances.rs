//! Multi-instance registry & file persistence compatible with `packages/desktop-core/src/instances.ts`
//! (`instances.json` v2 schema) and legacy single-instance `instance-origin.json` migration (#4283 / #5855).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use url::Url;

use crate::origins::{
    NormalizeOriginOptions, ValidateCanonicalOriginOptions, host_of_origin, is_valid_opaque_id,
    normalize_instance_origin, partition_for_instance_origin, validate_canonical_instance_origin,
};

pub const MAX_LABEL_LEN: usize = 64;
pub const MAX_SAVED_TABS: usize = 64;

pub const CONNECTOR_IDS: &[&str] = &[
    "claude-desktop",
    "claude-code",
    "vscode",
    "cursor",
    "codex",
    "antigravity",
    "opencode",
    "windsurf",
    "chatgpt",
    "gemini",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstanceConnectionStatus {
    Connected,
    Paused,
    NeedsSignin,
}

impl InstanceConnectionStatus {
    pub fn label(self) -> &'static str {
        match self {
            Self::Connected => "Connected",
            Self::Paused => "Offline",
            Self::NeedsSignin => "Sign in needed",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstanceTabState {
    pub urls: Vec<String>,
    pub active_index: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstanceRecord {
    pub instance_id: String,
    pub origin: String,
    pub label: String,
    pub status: InstanceConnectionStatus,
    pub created_at: u64,
    pub updated_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_tabs: Option<InstanceTabState>,
}

impl InstanceRecord {
    pub fn host(&self) -> String {
        host_of_origin(&self.origin)
    }

    pub fn partition(&self, allow_dev_http: bool) -> String {
        partition_for_instance_origin(&self.origin, NormalizeOriginOptions { allow_dev_http })
            .unwrap_or_else(|_| crate::origins::PARTITION_SERVERS.to_owned())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstanceRegistryState {
    pub version: u32,
    pub active_instance_id: Option<String>,
    pub instances: Vec<InstanceRecord>,
    pub connector_grants: BTreeMap<String, Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RegistryError {
    InvalidOrigin(String),
    DuplicateOrigin {
        origin: String,
        existing_id: String,
    },
    NotFound(String),
    PendingChanges {
        instance_id: String,
        origin: String,
        pending_count: usize,
        action: &'static str,
    },
    UnknownConnector(String),
    InvalidState(String),
    Io(String),
}

impl std::fmt::Display for RegistryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidOrigin(msg) => write!(f, "{msg}"),
            Self::DuplicateOrigin { origin, .. } => {
                write!(
                    f,
                    "Already added: {origin}. Select this instance in the switcher."
                )
            }
            Self::NotFound(id) => write!(f, "Unknown instance: {id}"),
            Self::PendingChanges {
                origin,
                pending_count,
                action,
                ..
            } => {
                let noun = if *pending_count == 1 {
                    "pending change"
                } else {
                    "pending changes"
                };
                write!(
                    f,
                    "Cannot {action} {origin} with {pending_count} {noun}. Sync pending edits first."
                )
            }
            Self::UnknownConnector(id) => write!(f, "Unknown connectorId: {id}"),
            Self::InvalidState(msg) => write!(f, "Invalid instance registry: {msg}"),
            Self::Io(msg) => write!(f, "Registry I/O error: {msg}"),
        }
    }
}

impl std::error::Error for RegistryError {}

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

pub fn default_instance_label(origin: &str) -> String {
    let Ok(url) = Url::parse(origin) else {
        return origin.chars().take(MAX_LABEL_LEN).collect();
    };
    let host = url.host_str().unwrap_or(origin);
    if host == "localhost" || host == "127.0.0.1" {
        return host_of_origin(origin);
    }
    let first = host.split('.').next().unwrap_or(host);
    first.chars().take(MAX_LABEL_LEN).collect()
}

fn normalize_label(raw: Option<&str>, origin: &str) -> String {
    let trimmed = raw
        .map(str::trim)
        .unwrap_or("")
        .chars()
        .take(MAX_LABEL_LEN)
        .collect::<String>();
    if trimmed.is_empty() {
        default_instance_label(origin)
    } else {
        trimmed
    }
}

fn is_sensitive_query_key(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "token" | "access_token" | "session_token" | "code" | "code_verifier" | "state" | "session"
    )
}

fn is_non_restorable_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    for prefix in ["/auth", "/sign-in", "/login", "/logout"] {
        if lower == prefix || lower.starts_with(&format!("{prefix}/")) {
            return true;
        }
    }
    false
}

pub fn filter_saved_tabs_for_origin(
    saved: &InstanceTabState,
    origin: &str,
    opts: NormalizeOriginOptions,
) -> InstanceTabState {
    let mut filtered_urls = Vec::new();
    let mut next_active = 0usize;
    for (idx, raw_url) in saved.urls.iter().enumerate() {
        if raw_url.is_empty() {
            continue;
        }
        let Ok(norm) = normalize_instance_origin(raw_url, opts) else {
            continue;
        };
        if norm != origin {
            continue;
        }
        let Ok(parsed) = Url::parse(raw_url) else {
            continue;
        };
        if is_non_restorable_path(parsed.path()) {
            continue;
        }
        if parsed
            .query_pairs()
            .any(|(k, _)| is_sensitive_query_key(&k))
        {
            continue;
        }
        if idx == saved.active_index {
            next_active = filtered_urls.len();
        }
        filtered_urls.push(parsed.as_str().to_owned());
        if filtered_urls.len() >= MAX_SAVED_TABS {
            break;
        }
    }
    let active_index = if filtered_urls.is_empty() {
        0
    } else {
        next_active.min(filtered_urls.len() - 1)
    };
    InstanceTabState {
        urls: filtered_urls,
        active_index,
    }
}

fn normalize_grants(
    raw: &BTreeMap<String, Vec<String>>,
    valid_ids: &HashSet<String>,
) -> BTreeMap<String, Vec<String>> {
    let mut out = BTreeMap::new();
    for &connector_id in CONNECTOR_IDS {
        let Some(list) = raw.get(connector_id) else {
            continue;
        };
        let mut seen = HashSet::new();
        let mut deduped = Vec::new();
        for id in list {
            if valid_ids.contains(id) && seen.insert(id.clone()) {
                deduped.push(id.clone());
            }
        }
        if !deduped.is_empty() {
            out.insert(connector_id.to_owned(), deduped);
        }
    }
    out
}

pub fn create_instance_id(seq_seed: u64, origin: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(seq_seed.to_le_bytes());
    hasher.update(origin.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    for byte in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("inst_{hex}")
}

impl Default for InstanceRegistryState {
    fn default() -> Self {
        Self::empty()
    }
}

impl InstanceRegistryState {
    pub fn empty() -> Self {
        Self {
            version: 2,
            active_instance_id: None,
            instances: Vec::new(),
            connector_grants: BTreeMap::new(),
        }
    }

    pub fn validate(raw: Self, opts: NormalizeOriginOptions) -> Result<Self, RegistryError> {
        if raw.version != 2 {
            return Err(RegistryError::InvalidState(format!(
                "unsupported version {}",
                raw.version
            )));
        }
        let mut seen_ids = HashSet::new();
        let mut seen_origins = HashSet::new();
        let mut instances = Vec::with_capacity(raw.instances.len());

        for item in raw.instances {
            if !is_valid_opaque_id(&item.instance_id) {
                return Err(RegistryError::InvalidState(format!(
                    "invalid instanceId {}",
                    item.instance_id
                )));
            }
            let origin = normalize_instance_origin(&item.origin, opts)
                .map_err(|e| RegistryError::InvalidOrigin(e.0))?;
            if !seen_ids.insert(item.instance_id.clone()) {
                return Err(RegistryError::InvalidState(format!(
                    "duplicate instanceId {}",
                    item.instance_id
                )));
            }
            if !seen_origins.insert(origin.clone()) {
                return Err(RegistryError::DuplicateOrigin {
                    origin,
                    existing_id: item.instance_id,
                });
            }
            let saved_tabs = item
                .saved_tabs
                .as_ref()
                .map(|tabs| filter_saved_tabs_for_origin(tabs, &origin, opts));
            instances.push(InstanceRecord {
                instance_id: item.instance_id,
                label: normalize_label(Some(&item.label), &origin),
                origin,
                status: item.status,
                created_at: item.created_at,
                updated_at: item.updated_at,
                saved_tabs,
            });
        }

        let active_instance_id = raw
            .active_instance_id
            .filter(|id| seen_ids.contains(id))
            .or_else(|| instances.first().map(|i| i.instance_id.clone()));

        Ok(Self {
            version: 2,
            active_instance_id,
            instances,
            connector_grants: normalize_grants(&raw.connector_grants, &seen_ids),
        })
    }

    /// Migrates a legacy single-instance `instance-origin.json` into v2 multi-instance state.
    pub fn migrate_legacy_single_instance(
        instance_origin: Option<&str>,
        connected_connectors: &[String],
        now: u64,
        opts: NormalizeOriginOptions,
    ) -> Self {
        let Some(raw_origin) = instance_origin else {
            return Self::empty();
        };
        let Ok(origin) = normalize_instance_origin(raw_origin, opts) else {
            return Self::empty();
        };
        let instance_id = create_instance_id(now, &origin);
        let record = InstanceRecord {
            instance_id: instance_id.clone(),
            label: default_instance_label(&origin),
            origin,
            status: InstanceConnectionStatus::Connected,
            created_at: now,
            updated_at: now,
            saved_tabs: None,
        };
        let mut grants = BTreeMap::new();
        for cid in connected_connectors {
            if CONNECTOR_IDS.contains(&cid.as_str()) {
                grants.insert(cid.clone(), vec![instance_id.clone()]);
            }
        }
        Self {
            version: 2,
            active_instance_id: Some(instance_id),
            instances: vec![record],
            connector_grants: grants,
        }
    }

    pub fn active_instance(&self) -> Option<&InstanceRecord> {
        let id = self.active_instance_id.as_deref()?;
        self.instances.iter().find(|i| i.instance_id == id)
    }

    pub fn get_by_id(&self, instance_id: &str) -> Option<&InstanceRecord> {
        self.instances.iter().find(|i| i.instance_id == instance_id)
    }

    pub fn get_by_origin(
        &self,
        origin: &str,
        opts: NormalizeOriginOptions,
    ) -> Option<&InstanceRecord> {
        let normalized = normalize_instance_origin(origin, opts).ok()?;
        self.instances.iter().find(|i| i.origin == normalized)
    }

    /// Adds a new instance after strict canonical origin and duplicate validation.
    /// Newly added instances NEVER inherit existing AI app connector grants (#4283).
    pub fn add_instance(
        &mut self,
        raw_origin: &str,
        label: Option<&str>,
        status: InstanceConnectionStatus,
        set_active: bool,
        now: u64,
        opts: NormalizeOriginOptions,
    ) -> Result<InstanceRecord, RegistryError> {
        let origin = validate_canonical_instance_origin(
            raw_origin,
            ValidateCanonicalOriginOptions {
                allow_dev_http: opts.allow_dev_http,
                allow_bare_host: true,
            },
        )
        .map_err(|e| RegistryError::InvalidOrigin(e.0))?;

        if let Some(dup) = self.instances.iter().find(|i| i.origin == origin) {
            return Err(RegistryError::DuplicateOrigin {
                origin,
                existing_id: dup.instance_id.clone(),
            });
        }

        let mut seed = now ^ (self.instances.len() as u64).wrapping_mul(0x9e37_79b9);
        let mut instance_id = create_instance_id(seed, &origin);
        while self.instances.iter().any(|i| i.instance_id == instance_id) {
            seed = seed.wrapping_add(1);
            instance_id = create_instance_id(seed, &origin);
        }

        let record = InstanceRecord {
            instance_id: instance_id.clone(),
            label: normalize_label(label, &origin),
            origin,
            status,
            created_at: now,
            updated_at: now,
            saved_tabs: None,
        };
        self.instances.push(record.clone());
        if set_active || self.active_instance_id.is_none() {
            self.active_instance_id = Some(instance_id);
        }
        Ok(record)
    }

    /// Switches ONLY `active_instance_id`. Never alters connector grants or other instances.
    pub fn switch_active(&mut self, instance_id: &str) -> Result<(), RegistryError> {
        if self.get_by_id(instance_id).is_none() {
            return Err(RegistryError::NotFound(instance_id.to_owned()));
        }
        self.active_instance_id = Some(instance_id.to_owned());
        Ok(())
    }

    pub fn update_status(
        &mut self,
        instance_id: &str,
        status: InstanceConnectionStatus,
        now: u64,
    ) -> Result<(), RegistryError> {
        let Some(target) = self
            .instances
            .iter_mut()
            .find(|i| i.instance_id == instance_id)
        else {
            return Err(RegistryError::NotFound(instance_id.to_owned()));
        };
        target.status = status;
        target.updated_at = now;
        Ok(())
    }

    pub fn save_tabs(
        &mut self,
        instance_id: &str,
        saved: &InstanceTabState,
        now: u64,
        opts: NormalizeOriginOptions,
    ) -> Result<(), RegistryError> {
        let Some(target) = self
            .instances
            .iter_mut()
            .find(|i| i.instance_id == instance_id)
        else {
            return Err(RegistryError::NotFound(instance_id.to_owned()));
        };
        target.saved_tabs = Some(filter_saved_tabs_for_origin(saved, &target.origin, opts));
        target.updated_at = now;
        Ok(())
    }

    /// Signs out a single instance, refusing if `pending_changes_count > 0`.
    pub fn sign_out_instance(
        &mut self,
        instance_id: &str,
        pending_changes_count: usize,
        now: u64,
    ) -> Result<(), RegistryError> {
        let target = self
            .get_by_id(instance_id)
            .ok_or_else(|| RegistryError::NotFound(instance_id.to_owned()))?;
        if pending_changes_count > 0 {
            return Err(RegistryError::PendingChanges {
                instance_id: target.instance_id.clone(),
                origin: target.origin.clone(),
                pending_count: pending_changes_count,
                action: "sign out of",
            });
        }
        self.update_status(instance_id, InstanceConnectionStatus::Paused, now)
    }

    /// Removes a single instance, stripping only its connector grants. Refuses when pending > 0.
    pub fn remove_instance(
        &mut self,
        instance_id: &str,
        pending_changes_count: usize,
    ) -> Result<InstanceRecord, RegistryError> {
        let idx = self
            .instances
            .iter()
            .position(|i| i.instance_id == instance_id)
            .ok_or_else(|| RegistryError::NotFound(instance_id.to_owned()))?;
        if pending_changes_count > 0 {
            let target = &self.instances[idx];
            return Err(RegistryError::PendingChanges {
                instance_id: target.instance_id.clone(),
                origin: target.origin.clone(),
                pending_count: pending_changes_count,
                action: "remove",
            });
        }
        let removed = self.instances.remove(idx);
        let valid_ids: HashSet<String> = self
            .instances
            .iter()
            .map(|i| i.instance_id.clone())
            .collect();
        self.connector_grants = normalize_grants(&self.connector_grants, &valid_ids);
        if self.active_instance_id.as_deref() == Some(instance_id) {
            self.active_instance_id = self
                .instances
                .iter()
                .find(|i| i.status == InstanceConnectionStatus::Connected)
                .or_else(|| self.instances.first())
                .map(|i| i.instance_id.clone());
        }
        Ok(removed)
    }

    pub fn set_connector_grants(
        &mut self,
        connector_id: &str,
        instance_ids: &[String],
    ) -> Result<(), RegistryError> {
        if !CONNECTOR_IDS.contains(&connector_id) {
            return Err(RegistryError::UnknownConnector(connector_id.to_owned()));
        }
        let valid_ids: HashSet<&str> = self
            .instances
            .iter()
            .map(|i| i.instance_id.as_str())
            .collect();
        let mut deduped = Vec::new();
        let mut seen = HashSet::new();
        for id in instance_ids {
            if !valid_ids.contains(id.as_str()) {
                return Err(RegistryError::NotFound(id.clone()));
            }
            if seen.insert(id.clone()) {
                deduped.push(id.clone());
            }
        }
        if deduped.is_empty() {
            self.connector_grants.remove(connector_id);
        } else {
            self.connector_grants
                .insert(connector_id.to_owned(), deduped);
        }
        Ok(())
    }

    pub fn connector_ids_for_instance(&self, instance_id: &str) -> Vec<String> {
        self.connector_grants
            .iter()
            .filter(|(_, ids)| ids.iter().any(|id| id == instance_id))
            .map(|(cid, _)| cid.clone())
            .collect()
    }

    pub fn has_connector_grant(&self, connector_id: &str, instance_id: &str) -> bool {
        let Some(inst) = self.get_by_id(instance_id) else {
            return false;
        };
        if inst.status != InstanceConnectionStatus::Connected {
            return false;
        }
        self.connector_grants
            .get(connector_id)
            .is_some_and(|ids| ids.iter().any(|id| id == instance_id))
    }

    pub fn duplicate_labels(&self) -> HashSet<String> {
        let mut counts: HashMap<String, usize> = HashMap::new();
        for inst in &self.instances {
            let key = inst.label.trim().to_ascii_lowercase();
            *counts.entry(key).or_default() += 1;
        }
        counts
            .into_iter()
            .filter_map(|(label, count)| (count > 1).then_some(label))
            .collect()
    }
}

/// Atomic file-backed registry compatible with Electron Desktop's `instances.json`.
#[derive(Clone, Debug)]
pub struct FileInstanceRegistryStore {
    pub registry_path: PathBuf,
    pub legacy_config_path: Option<PathBuf>,
    pub allow_dev_http: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyOriginFile {
    instance_origin: Option<String>,
}

impl FileInstanceRegistryStore {
    pub fn new(
        registry_path: PathBuf,
        legacy_config_path: Option<PathBuf>,
        allow_dev_http: bool,
    ) -> Self {
        Self {
            registry_path,
            legacy_config_path,
            allow_dev_http,
        }
    }

    pub fn load(&self) -> InstanceRegistryState {
        let opts = NormalizeOriginOptions {
            allow_dev_http: self.allow_dev_http,
        };
        if self.registry_path.exists() {
            if let Ok(raw) = fs::read_to_string(&self.registry_path)
                && let Ok(parsed) = serde_json::from_str::<InstanceRegistryState>(&raw)
                && let Ok(validated) = InstanceRegistryState::validate(parsed, opts)
            {
                return validated;
            }
            return InstanceRegistryState::empty();
        }
        if let Some(legacy_path) = &self.legacy_config_path
            && legacy_path.exists()
            && let Ok(raw) = fs::read_to_string(legacy_path)
            && let Ok(parsed) = serde_json::from_str::<LegacyOriginFile>(&raw)
        {
            let migrated = InstanceRegistryState::migrate_legacy_single_instance(
                parsed.instance_origin.as_deref(),
                &[],
                now_millis(),
                opts,
            );
            let _ = self.save(&migrated);
            return migrated;
        }
        InstanceRegistryState::empty()
    }

    pub fn save(&self, state: &InstanceRegistryState) -> Result<(), RegistryError> {
        write_atomic_json(&self.registry_path, state)
    }
}

fn write_atomic_json<T: Serialize>(path: &Path, value: &T) -> Result<(), RegistryError> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| RegistryError::Io(e.to_string()))?;
    }
    let json = serde_json::to_string_pretty(value).map_err(|e| RegistryError::Io(e.to_string()))?;
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    let mut open_opts = fs::OpenOptions::new();
    open_opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.mode(0o600);
    }
    let mut file = open_opts
        .open(&tmp)
        .map_err(|e| RegistryError::Io(e.to_string()))?;
    file.write_all(format!("{json}\n").as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|e| {
            let _ = fs::remove_file(&tmp);
            RegistryError::Io(e.to_string())
        })?;
    drop(file);
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        RegistryError::Io(e.to_string())
    })
}
