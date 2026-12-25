//! OS keychain storage for per-instance desktop session tokens via `rune::credentials`.
//!
//! Security invariants:
//! - Bearer / session tokens are NEVER written to `instances.json` or logs.
//! - Each instance's secret is stored strictly under `(APP_ID, origin_token_key(instance_id))`
//!   using exact-account OS keychain APIs (`write_account` / `read_account` / `delete_account`)
//!   so sibling instances stay isolated across macOS Keychain, Windows Credential Manager,
//!   and Linux Secret Service (D-Bus).
//! - Headless CI and unit tests inject [`InstanceCredentialStore::in_memory`] so tests never
//!   prompt or mutate the developer's OS keychain.

use std::fmt;

use rune::credentials::{CredentialError, Credentials};

use crate::origins::origin_token_key;
use crate::state::APP_ID;

/// Upper bound on stored token byte length (stays strictly beneath Windows Credential Manager's
/// 2,560-byte `CredentialBlobSize` cap).
pub const MAX_SESSION_TOKEN_BYTES: usize = 2048;

/// Redacted wrapper around a retrieved session token so `Debug` output never exposes secrets.
#[derive(Clone, PartialEq, Eq)]
pub struct SessionSecret(String);

impl SessionSecret {
    pub fn new(token: impl Into<String>) -> Result<Self, TokenStoreError> {
        let trimmed = token.into().trim().to_owned();
        if trimmed.is_empty() {
            return Err(TokenStoreError::InvalidSecret(
                "Session token must not be empty".into(),
            ));
        }
        if trimmed.len() > MAX_SESSION_TOKEN_BYTES {
            return Err(TokenStoreError::InvalidSecret(format!(
                "Session token exceeds {MAX_SESSION_TOKEN_BYTES} bytes"
            )));
        }
        if trimmed.bytes().any(|b| b <= 0x1f || b == 0x7f) {
            return Err(TokenStoreError::InvalidSecret(
                "Session token contains control characters".into(),
            ));
        }
        Ok(Self(trimmed))
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SessionSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SessionSecret(<redacted>)")
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TokenStoreError {
    InvalidInstanceId(String),
    InvalidSecret(String),
    CorruptedEncoding,
    Backend(CredentialError),
}

impl TokenStoreError {
    /// Calm, human-readable message safe to show in Desktop UI without exposing internals.
    pub fn user_message(&self) -> &'static str {
        match self {
            Self::InvalidInstanceId(_) | Self::InvalidSecret(_) => {
                "Could not save your sign-in session. Try signing in again."
            }
            Self::CorruptedEncoding => {
                "Your saved sign-in session could not be read. Sign in again to reconnect."
            }
            Self::Backend(CredentialError::Denied) => {
                "Access to your system keychain was declined. Allow keychain access and try again."
            }
            Self::Backend(CredentialError::Unsupported) => {
                "Secure credential storage is unavailable on this system."
            }
            Self::Backend(_) => "Could not reach your system keychain. Try again in a moment.",
        }
    }
}

impl fmt::Display for TokenStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInstanceId(msg) | Self::InvalidSecret(msg) => f.write_str(msg),
            Self::CorruptedEncoding => f.write_str("Stored session token is not valid UTF-8"),
            Self::Backend(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for TokenStoreError {}

/// Per-instance OS keychain wrapper backed by [`rune::credentials::Credentials`].
#[derive(Clone, Debug)]
pub struct InstanceCredentialStore {
    service: String,
    credentials: Credentials,
}

impl InstanceCredentialStore {
    /// Connects to the platform's OS credential store (automatically in-memory under headless
    /// Rune runs and `RUNE_CREDENTIALS=memory`).
    pub fn system() -> Self {
        Self {
            service: APP_ID.to_owned(),
            credentials: Credentials::system(),
        }
    }

    /// Creates an isolated process-local in-memory store for headless CI and unit tests.
    pub fn in_memory() -> Self {
        Self {
            service: APP_ID.to_owned(),
            credentials: Credentials::memory(),
        }
    }

    /// Wraps an injected [`Credentials`] handle with a custom service identifier.
    pub fn with_service(service: impl Into<String>, credentials: Credentials) -> Self {
        Self {
            service: service.into(),
            credentials,
        }
    }

    pub fn service_name(&self) -> &str {
        &self.service
    }

    pub fn is_persistent(&self) -> bool {
        self.credentials.is_persistent()
    }

    /// Saves or replaces the session token for `instance_id` without affecting sibling instances.
    /// Blocks on OS keychain I/O; invoke off the UI thread when `is_persistent()` is true.
    pub fn write_session_token(
        &self,
        instance_id: &str,
        token: &SessionSecret,
    ) -> Result<(), TokenStoreError> {
        let account =
            origin_token_key(instance_id).map_err(|e| TokenStoreError::InvalidInstanceId(e.0))?;
        self.credentials
            .write_account(&self.service, &account, token.expose().as_bytes())
            .map_err(TokenStoreError::Backend)
    }

    /// Reads the stored session token for `instance_id`, returning `Ok(None)` when signed out.
    /// Blocks on OS keychain I/O; invoke off the UI thread when `is_persistent()` is true.
    pub fn read_session_token(
        &self,
        instance_id: &str,
    ) -> Result<Option<SessionSecret>, TokenStoreError> {
        let account =
            origin_token_key(instance_id).map_err(|e| TokenStoreError::InvalidInstanceId(e.0))?;
        let Some(cred) = self
            .credentials
            .read_account(&self.service, &account)
            .map_err(TokenStoreError::Backend)?
        else {
            return Ok(None);
        };
        let raw = String::from_utf8(cred.secret().to_vec())
            .map_err(|_| TokenStoreError::CorruptedEncoding)?;
        SessionSecret::new(raw).map(Some)
    }

    /// Deletes only `instance_id`'s stored session token, leaving sibling instances intact.
    /// Returns `Ok(true)` if a stored token was removed, or `Ok(false)` if none existed.
    pub fn delete_session_token(&self, instance_id: &str) -> Result<bool, TokenStoreError> {
        let account =
            origin_token_key(instance_id).map_err(|e| TokenStoreError::InvalidInstanceId(e.0))?;
        self.credentials
            .delete_account(&self.service, &account)
            .map_err(TokenStoreError::Backend)
    }
}
