//! Canonical Open Artifacts Studio design tokens ported 1:1 from `packages/ui/src/tokens/tokens.css`,
//! `apps/desktop/src/renderer/styles/chrome.css`, and `apps/desktop/src/renderer/components/instances.css`,
//! plus per-profile safe `ThemePreference` persistence and two-way Appearance sync (`#4657` / `#5888`).

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use rune::tok::TextStyle;
use rune::{Color, ColorScheme};
use serde::{Deserialize, Serialize};

const MAX_THEME_FILE_BYTES: u64 = 32;
pub const APPEARANCE_SAVE_ERROR_COPY: &str =
    "Couldn’t save appearance. Your last choice is still active.";

fn encode_hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Per-computer Desktop Appearance preference (`#4657` / `#5888`), matching
/// `@oa/desktop-core` `ThemePreference = "system" | "light" | "dark"`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ThemePreference {
    #[default]
    System,
    Light,
    Dark,
}

impl ThemePreference {
    pub const ALL: [Self; 3] = [Self::System, Self::Light, Self::Dark];

    pub fn parse_strict(raw: &str) -> Option<Self> {
        match raw.trim() {
            "system" => Some(Self::System),
            "light" => Some(Self::Light),
            "dark" => Some(Self::Dark),
            _ => None,
        }
    }

    /// Anything other than an exact known value falls back to following the OS.
    pub fn parse_lossy(raw: &str) -> Self {
        Self::parse_strict(raw).unwrap_or(Self::System)
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::System => "System",
            Self::Light => "Light",
            Self::Dark => "Dark",
        }
    }

    pub const fn to_color_scheme(self) -> ColorScheme {
        match self {
            Self::System => ColorScheme::System,
            Self::Light => ColorScheme::Light,
            Self::Dark => ColorScheme::Dark,
        }
    }

    pub const fn resolve_dark(self, system_dark: bool) -> bool {
        match self {
            Self::System => system_dark,
            Self::Light => false,
            Self::Dark => true,
        }
    }

    pub const fn resolved_name(self, system_dark: bool) -> &'static str {
        if self.resolve_dark(system_dark) {
            "dark"
        } else {
            "light"
        }
    }
}

/// Safe atomic per-profile persistence for `theme-preference` (`0o600`, symlink-refusing, bounded read).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThemePreferenceStore {
    pub path: PathBuf,
}

impl ThemePreferenceStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    pub fn for_profile_dir(profile_dir: &Path) -> Self {
        Self {
            path: profile_dir.join("theme-preference"),
        }
    }

    /// Reads the saved preference safely without following symlinks; missing or invalid values
    /// fall back to `ThemePreference::System`.
    pub fn load(&self) -> ThemePreference {
        let Ok(meta) = fs::symlink_metadata(&self.path) else {
            return ThemePreference::System;
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return ThemePreference::System;
        }
        if meta.len() > MAX_THEME_FILE_BYTES {
            return ThemePreference::System;
        }
        let Ok(file) = fs::File::open(&self.path) else {
            return ThemePreference::System;
        };
        let Ok(opened_meta) = file.metadata() else {
            return ThemePreference::System;
        };
        if !opened_meta.file_type().is_file() || opened_meta.len() > MAX_THEME_FILE_BYTES {
            return ThemePreference::System;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if opened_meta.dev() != meta.dev() || opened_meta.ino() != meta.ino() {
                return ThemePreference::System;
            }
        }
        let mut bytes = Vec::new();
        if file
            .take(MAX_THEME_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .is_err()
            || (bytes.len() as u64) > MAX_THEME_FILE_BYTES
        {
            return ThemePreference::System;
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            return ThemePreference::System;
        };
        ThemePreference::parse_lossy(text)
    }

    /// Writes `preference` atomically with `0o600` permissions on Unix using a CSPRNG-suffixed
    /// exclusively created tempfile (`O_CREAT | O_EXCL`). Fails closed if the target path is a
    /// symlink/directory or parent directory cannot be written.
    pub fn save(&self, preference: ThemePreference) -> Result<(), String> {
        if let Ok(meta) = fs::symlink_metadata(&self.path)
            && (meta.file_type().is_symlink() || meta.file_type().is_dir())
        {
            return Err("Refusing to write theme preference to symlink or directory".into());
        }
        if let Some(parent) = self.path.parent() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(parent)
                    .map_err(|e| format!("Could not prepare theme settings folder: {e}"))?;
            }
            #[cfg(not(unix))]
            {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Could not prepare theme settings folder: {e}"))?;
            }
        }
        let mut suffix_raw = [0u8; 16];
        rune_rand::fill_os_random(&mut suffix_raw)
            .map_err(|e| format!("OS CSPRNG unavailable for theme tempfile: {e:?}"))?;
        let tmp_suffix = encode_hex_lower(&suffix_raw);
        let tmp = self.path.with_extension(format!("pref.{tmp_suffix}.tmp"));
        let mut open_opts = fs::OpenOptions::new();
        // Exclusive creation (`O_CREAT | O_EXCL`) refuses pre-planted symlinks or collisions.
        open_opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open_opts.mode(0o600);
        }
        let mut file = open_opts
            .open(&tmp)
            .map_err(|e| format!("Could not save theme preference: {e}"))?;
        file.write_all(preference.as_str().as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|e| {
                let _ = fs::remove_file(&tmp);
                format!("Could not write theme preference: {e}")
            })?;
        drop(file);
        fs::rename(&tmp, &self.path).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("Could not commit theme preference: {e}")
        })
    }
}

/// Two-way Appearance sync controller between Desktop Settings (`Settings > Desktop > Appearance`),
/// native Rune titlebar/chrome (`ColorScheme`), and embedded workspace webviews (`#4657` / `#5888`).
#[derive(Clone, Debug)]
pub struct ThemeSyncController {
    preference: ThemePreference,
    store: Option<ThemePreferenceStore>,
    last_pushed_to_webview: Option<ThemePreference>,
    save_error: Option<String>,
    failed_preference: Option<ThemePreference>,
}

impl Default for ThemeSyncController {
    fn default() -> Self {
        Self::in_memory(ThemePreference::System)
    }
}

impl ThemeSyncController {
    pub fn in_memory(initial: ThemePreference) -> Self {
        Self {
            preference: initial,
            store: None,
            last_pushed_to_webview: None,
            save_error: None,
            failed_preference: None,
        }
    }

    pub fn with_store(store: ThemePreferenceStore) -> Self {
        let initial = store.load();
        Self {
            preference: initial,
            store: Some(store),
            last_pushed_to_webview: None,
            save_error: None,
            failed_preference: None,
        }
    }

    pub const fn preference(&self) -> ThemePreference {
        self.preference
    }

    pub fn save_error(&self) -> Option<&str> {
        self.save_error.as_deref()
    }

    pub const fn failed_preference(&self) -> Option<ThemePreference> {
        self.failed_preference
    }

    pub fn clear_save_error(&mut self) {
        self.save_error = None;
        self.failed_preference = None;
    }

    /// Records a simulated persistence error (used by headless visual verification scenes).
    pub fn set_save_error_for_scene(&mut self, attempted: ThemePreference) {
        self.save_error = Some(APPEARANCE_SAVE_ERROR_COPY.to_owned());
        self.failed_preference = Some(attempted);
    }

    pub const fn color_scheme(&self) -> ColorScheme {
        self.preference.to_color_scheme()
    }

    pub const fn resolve_dark(&self, system_dark: bool) -> bool {
        self.preference.resolve_dark(system_dark)
    }

    /// Strict write-first update from Desktop Settings (`setStrict` parity with `theme-preference.ts`).
    /// On disk persistence failure, rolls back cleanly to the previous selection and records a
    /// Retry target without stealing focus.
    pub fn set_from_desktop_ui(&mut self, next: ThemePreference) -> Result<bool, String> {
        if let Some(store) = &self.store
            && let Err(_err) = store.save(next)
        {
            let msg = APPEARANCE_SAVE_ERROR_COPY.to_owned();
            self.save_error = Some(msg.clone());
            self.failed_preference = Some(next);
            return Err(msg);
        }
        let changed = self.preference != next;
        self.preference = next;
        self.save_error = None;
        self.failed_preference = None;
        Ok(changed)
    }

    /// Applies a `themePreference` change reported by the embedded web workspace bridge using the
    /// same write-first rollback semantics as Desktop Settings. Marks `last_pushed_to_webview` on
    /// success so native chrome syncs without bouncing an echo back.
    pub fn apply_from_workspace_bridge(&mut self, next: ThemePreference) -> Result<bool, String> {
        if let Some(store) = &self.store
            && let Err(_err) = store.save(next)
        {
            let msg = APPEARANCE_SAVE_ERROR_COPY.to_owned();
            self.save_error = Some(msg.clone());
            self.failed_preference = Some(next);
            return Err(msg);
        }
        let changed = self.preference != next;
        self.preference = next;
        self.last_pushed_to_webview = Some(next);
        self.save_error = None;
        self.failed_preference = None;
        Ok(changed)
    }

    /// Returns `Some(pref)` when the embedded webview needs a push update (deduplicated to avoid
    /// redundant JS evals or focus disturbance).
    pub fn take_webview_push_if_needed(&mut self) -> Option<ThemePreference> {
        if self.last_pushed_to_webview == Some(self.preference) {
            return None;
        }
        self.last_pushed_to_webview = Some(self.preference);
        Some(self.preference)
    }

    /// Forces the next sync cycle to re-push the active preference (e.g. after tab/instance switch).
    pub fn reset_webview_sync(&mut self) {
        self.last_pushed_to_webview = None;
    }
}

/// Studio palette resolved for light or dark mode.
#[derive(Clone, Copy, Debug)]
pub struct StudioTheme {
    pub bg: Color,
    pub chrome: Color,
    pub surface: Color,
    pub surface_2: Color,
    pub sunken: Color,
    pub divider: Color,
    pub border: Color,
    pub border_strong: Color,
    pub text: Color,
    pub text_2: Color,
    pub text_muted: Color,
    pub accent: Color,
    pub accent_fg: Color,
    pub accent_soft: Color,
    pub accent_text: Color,
    pub success: Color,
    pub success_fg: Color,
    pub success_soft: Color,
    pub danger: Color,
    pub danger_soft: Color,
    pub warning: Color,
    pub warning_soft: Color,
    pub amber: Color,
    pub scrim: Color,
    pub shadow_color: Color,
}

impl StudioTheme {
    pub fn resolve(dark: bool) -> Self {
        if dark {
            Self {
                bg: hex(0x13, 0x15, 0x18),
                chrome: hex(0x17, 0x19, 0x1d),
                surface: hex(0x1c, 0x1f, 0x23),
                surface_2: hex(0x21, 0x24, 0x29),
                sunken: hex(0x18, 0x1a, 0x1e),
                divider: hex(0x2c, 0x30, 0x37),
                border: hex(0x3b, 0x41, 0x4a),
                border_strong: hex(0x67, 0x6e, 0x78),
                text: hex(0xe9, 0xeb, 0xee),
                text_2: hex(0xb7, 0xbd, 0xc6),
                text_muted: hex(0x90, 0x97, 0xa1),
                accent: hex(0x7f, 0x9c, 0xff),
                accent_fg: hex(0xa3, 0xb8, 0xff),
                accent_soft: hex(0x1f, 0x2a, 0x4a),
                accent_text: hex(0x13, 0x15, 0x18),
                success: hex(0x5b, 0xc7, 0x7f),
                success_fg: hex(0x6f, 0xd0, 0x8f),
                success_soft: hex(0x17, 0x30, 0x22),
                danger: hex(0xff, 0x7f, 0x6b),
                danger_soft: hex(0x3a, 0x1e, 0x1a),
                warning: hex(0xe7, 0xb4, 0x4f),
                warning_soft: hex(0x35, 0x29, 0x14),
                amber: hex(0xf5, 0x9e, 0x0b),
                scrim: Color::BLACK.alpha(0.60),
                shadow_color: Color::BLACK.alpha(0.42),
            }
        } else {
            Self {
                bg: hex(0xee, 0xf0, 0xf3),
                chrome: hex(0xf5, 0xf6, 0xf8),
                surface: hex(0xff, 0xff, 0xff),
                surface_2: hex(0xf6, 0xf7, 0xf9),
                sunken: hex(0xec, 0xee, 0xf1),
                divider: hex(0xe0, 0xe3, 0xe8),
                border: hex(0xbe, 0xc4, 0xcd),
                border_strong: hex(0x84, 0x8b, 0x95),
                text: hex(0x15, 0x18, 0x1c),
                text_2: hex(0x45, 0x4c, 0x56),
                text_muted: hex(0x5f, 0x66, 0x70),
                accent: hex(0x23, 0x50, 0xd0),
                accent_fg: hex(0x1d, 0x45, 0xb8),
                accent_soft: hex(0xe7, 0xed, 0xfc),
                accent_text: hex(0xff, 0xff, 0xff),
                success: hex(0x15, 0x7a, 0x3a),
                success_fg: hex(0x15, 0x7a, 0x3a),
                success_soft: hex(0xe3, 0xf3, 0xe8),
                danger: hex(0xbe, 0x2f, 0x1c),
                danger_soft: hex(0xfb, 0xe7, 0xe3),
                warning: hex(0x8a, 0x5a, 0x00),
                warning_soft: hex(0xfb, 0xf0, 0xd9),
                amber: hex(0xd9, 0x77, 0x06),
                scrim: Color::BLACK.alpha(0.32),
                shadow_color: Color::srgb_u8(20, 24, 30).alpha(0.08),
            }
        }
    }

    /// Monogram badge background matching `.oa-inst-mark` (`m0`–`m3` in `instances.css`).
    pub fn instance_mark_color(index: usize) -> Color {
        match index % 4 {
            0 => hex(0x33, 0x5d, 0xbb),
            1 => hex(0x14, 0x75, 0x64),
            2 => hex(0x8c, 0x4f, 0x81),
            _ => hex(0x78, 0x55, 0x29),
        }
    }
}

#[inline]
pub fn hex(r: u8, g: u8, b: u8) -> Color {
    Color::srgb_u8(r, g, b)
}

/// Standard Studio typography scale (`--oa-text-*`).
pub mod fonts {
    use super::TextStyle;

    pub const XS: TextStyle = TextStyle::new(11.5, 400.0);
    pub const XS_MEDIUM: TextStyle = TextStyle::new(11.5, 500.0);
    pub const XS_SEMI: TextStyle = TextStyle::new(11.5, 600.0);
    pub const STEP: TextStyle = TextStyle::new(12.0, 400.0);
    pub const STEP_ACTIVE: TextStyle = TextStyle::new(12.0, 600.0);
    pub const SM: TextStyle = TextStyle::new(13.0, 400.0);
    pub const SM_MEDIUM: TextStyle = TextStyle::new(13.0, 500.0);
    pub const SM_SEMI: TextStyle = TextStyle::new(13.0, 600.0);
    pub const MD: TextStyle = TextStyle::new(14.0, 400.0);
    pub const MD_SEMI: TextStyle = TextStyle::new(14.0, 600.0);
    pub const LG_SEMI: TextStyle = TextStyle::new(16.0, 600.0);
    pub const H18_SEMI: TextStyle = TextStyle::new(18.0, 600.0);
    pub const XL_SEMI: TextStyle = TextStyle::new(20.0, 600.0);
    pub const MONO_XS: TextStyle = TextStyle::new(11.0, 500.0).mono();
    pub const MONO_SM: TextStyle = TextStyle::new(12.0, 400.0).mono();
    pub const BADGE_INITIAL: TextStyle = TextStyle::new(10.0, 600.0);
    pub const BADGE_INITIAL_MD: TextStyle = TextStyle::new(12.0, 600.0);
}

/// Studio radii and layout constants (`chrome.css` / `instances.css`).
pub const TITLEBAR_HEIGHT: f32 = 40.0;
pub const RADIUS_SM: f32 = 4.0;
pub const RADIUS_MD: f32 = 6.0;
pub const RADIUS_LG: f32 = 8.0;
pub const RADIUS_POPOVER: f32 = 10.0;
pub const RADIUS_MODAL: f32 = 12.0;

pub fn mac_light_red() -> Color {
    hex(0xff, 0x5f, 0x57)
}

pub fn mac_light_yellow() -> Color {
    hex(0xfe, 0xbc, 0x2e)
}

pub fn mac_light_green() -> Color {
    hex(0x28, 0xc8, 0x40)
}
