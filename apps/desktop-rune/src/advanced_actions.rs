//! Actions behind the `Updates` and `Advanced` Settings tabs (`SettingsView.tsx`,
//! `desktop-settings.ts`). Nothing here runs a shell or copies a credential.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rune::Tx;
use rune_update::transport::UreqTransport;
use serde_json::json;

use crate::bus_bridge::{BusSpawnSpec, installed_helper_spec};
use crate::state::{AppState, DesktopScreen, InstanceDialogMode, UpdateCheck};
use crate::updater::DesktopUpdateController;

const ACTION_FAILED: &str = "Could not complete the action. Try again.";
const INSTALL_FAILED: &str =
    "Could not install CLI tools. Check the directory permissions and existing commands.";

/// The MCP address of a workspace.
pub fn mcp_url(origin: &str) -> String {
    format!("{}/mcp", origin.trim_end_matches('/'))
}

/// Manual-setup config: the address only, so it holds no secret (`connectorClipboardText`).
pub fn mcp_config_json(origin: &str) -> String {
    let config = json!({"mcpServers": {"open-artifacts": {"url": mcp_url(origin)}}});
    format!("{config:#}\n")
}

pub fn check_release_feed() -> UpdateCheck {
    let controller = DesktopUpdateController::production(env!("CARGO_PKG_VERSION"));
    match controller.check_only(&UreqTransport::new()) {
        Ok(Some(version)) => UpdateCheck::Available { version },
        Ok(None) => UpdateCheck::UpToDate,
        Err(_) => UpdateCheck::Failed,
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

pub fn default_cli_bin_dir() -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        Some(PathBuf::from("/usr/local/bin"))
    } else {
        home_dir().map(|h| h.join(".local").join("bin"))
    }
}

/// `oa` must never point at a `cargo run` build.
pub fn installed_app_exe() -> Option<PathBuf> {
    if cfg!(debug_assertions) {
        None
    } else {
        std::env::current_exe().ok()
    }
}

/// The bin directory as the row describes it.
pub fn cli_bin_label() -> &'static str {
    if cfg!(target_os = "macos") {
        "/usr/local/bin"
    } else if cfg!(windows) {
        "%USERPROFILE%\\.local\\bin"
    } else {
        "~/.local/bin"
    }
}

enum Launcher {
    #[cfg(unix)]
    Link(PathBuf),
    Script(String),
}

impl Launcher {
    fn matches(&self, path: &Path, meta: &fs::Metadata) -> bool {
        match self {
            #[cfg(unix)]
            Self::Link(to) => meta.is_symlink() && fs::read_link(path).is_ok_and(|t| t == *to),
            Self::Script(body) => {
                meta.is_file()
                    && meta.len() == body.len() as u64
                    && fs::read_to_string(path).is_ok_and(|t| t == *body)
            }
        }
    }

    fn create(&self, path: &Path) -> std::io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Link(to) => std::os::unix::fs::symlink(to, path),
            Self::Script(body) => {
                let mut open = fs::OpenOptions::new();
                open.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    open.mode(0o755);
                }
                open.open(path)?.write_all(body.as_bytes())
            }
        }
    }
}

#[cfg(unix)]
fn launchers(app: &Path, bus: &[&str]) -> Result<Vec<(&'static str, Launcher)>, String> {
    let quoted: Vec<String> = bus
        .iter()
        .map(|a| format!("'{}'", a.replace('\'', "'\\''")))
        .collect();
    Ok(vec![
        ("oa", Launcher::Link(app.to_owned())),
        (
            "oa-bus",
            Launcher::Script(format!("#!/bin/sh\nexec {} \"$@\"\n", quoted.join(" "))),
        ),
    ])
}

/// Whether `cmd.exe` takes a quoted value literally.
pub fn cmd_safe(value: &str) -> bool {
    !value.contains(['"', '%', '!', '\r', '\n', '\0'])
}

#[cfg(not(unix))]
fn launchers(app: &Path, bus: &[&str]) -> Result<Vec<(&'static str, Launcher)>, String> {
    let app = app.to_string_lossy();
    if !bus.iter().chain([&app.as_ref()]).all(|a| cmd_safe(a)) {
        return Err("Unsafe path".into());
    }
    let quoted: Vec<String> = bus.iter().map(|a| format!("\"{a}\"")).collect();
    Ok(vec![
        (
            "oa.cmd",
            Launcher::Script(format!("@echo off\r\nstart \"\" \"{app}\"\r\n")),
        ),
        (
            "oa-bus.cmd",
            Launcher::Script(format!("@echo off\r\n{} %*\r\n", quoted.join(" "))),
        ),
    ])
}

/// Creates `oa` and `oa-bus` in `bin`. Never replaces or follows an existing command, and
/// writes nothing when either name is taken (`installTools`, `desktop-settings.ts`).
pub fn install_cli_tools(bin: &Path, app: &Path, bus: &BusSpawnSpec) -> Result<(), String> {
    let command = bus.command.to_str().ok_or("Unsafe path")?;
    let mut argv = vec![command];
    argv.extend(bus.args.iter().map(String::as_str));
    fs::create_dir_all(bin).map_err(|e| e.to_string())?;
    if !fs::symlink_metadata(bin).is_ok_and(|m| m.is_dir()) {
        return Err("Unsafe directory".into());
    }
    let mut pending = Vec::new();
    for (name, launcher) in launchers(app, &argv)? {
        let path = bin.join(name);
        match fs::symlink_metadata(&path) {
            Ok(meta) if launcher.matches(&path, &meta) => {}
            Ok(_) => return Err("CLI already installed".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => pending.push((path, launcher)),
            Err(e) => return Err(e.to_string()),
        }
    }
    for (path, launcher) in pending {
        launcher.create(&path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// `<bus home>/logs`, private, with neither folder a link.
fn private_log_dir(bus_home: &Path) -> std::io::Result<PathBuf> {
    let real_dir = |path: &Path| -> std::io::Result<()> {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(path) {
            Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e),
            _ => {}
        }
        if fs::symlink_metadata(path)?.is_dir() {
            Ok(())
        } else {
            Err(std::io::Error::other("log folder is a link"))
        }
    };
    real_dir(bus_home)?;
    let dir = bus_home.join("logs");
    real_dir(&dir)?;
    if fs::canonicalize(&dir)?.parent() != Some(fs::canonicalize(bus_home)?.as_path()) {
        return Err(std::io::Error::other("log folder is outside the bus home"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(dir)
}

impl AppState {
    pub fn check_for_updates(&mut self) {
        if matches!(
            self.update_check,
            UpdateCheck::Checking
                | UpdateCheck::Downloading { .. }
                | UpdateCheck::Verifying { .. }
                | UpdateCheck::Ready { .. }
        ) {
            return;
        }
        let checker = Arc::clone(&self.update_checker);
        let Some(handle) = self.app_handle.clone() else {
            self.set_update_check(checker());
            return;
        };
        self.set_update_check(UpdateCheck::Checking);
        let spawned = rune::task::spawn("oa-update-check", move || {
            let result = checker();
            handle.update(move |s: &mut AppState, _| s.set_update_check(result));
        });
        if spawned.is_err() {
            self.set_update_check(UpdateCheck::Failed);
        }
    }

    pub fn review_helper_status(&mut self) {
        self.helper_open = true;
        crate::desktop::spawn_bus_probe(self);
    }

    /// Opens sign-in for another workspace; the current one stays signed in.
    pub fn switch_workspace(&mut self) {
        self.dismiss_popovers();
        self.signin_input.replace_text("");
        self.signin_error = None;
        self.switching_workspace = true;
        self.screen = DesktopScreen::SignIn;
    }

    pub fn cancel_switch_workspace(&mut self) {
        self.end_workspace_switch();
        self.screen = DesktopScreen::Settings;
    }

    /// Drops a `Switch workspace` in progress, including its browser sign-in.
    pub fn end_workspace_switch(&mut self) {
        if self.switching_workspace {
            self.cancel_pending_signin();
            self.switching_workspace = false;
        }
    }

    /// Whether the `Switch workspace` card is what the sign-in screen shows.
    pub fn showing_switch_card(&self) -> bool {
        self.screen == DesktopScreen::SignIn
            && self.switching_workspace
            && self.connected_active_instance().is_some()
    }

    /// Opens the sign-out dialog, which holds the pending-changes guard.
    pub fn request_sign_out_active(&mut self) {
        if let Some(inst) = self.connected_active_instance() {
            let instance_id = inst.instance_id.clone();
            self.dialog_error = None;
            self.instance_dialog = Some(InstanceDialogMode::SignOut { instance_id });
        }
    }

    pub fn show_logs(&mut self, tx: &mut Tx) {
        let opened = self
            .bus_home
            .as_deref()
            .and_then(|home| private_log_dir(home).ok())
            .is_some_and(|dir| tx.open_path(dir).is_ok());
        self.settings_note = (!opened).then(|| ACTION_FAILED.into());
    }

    fn copy_for_workspace(&mut self, tx: &mut Tx, text: fn(&str) -> String, done: &str) {
        match self.connected_active_instance() {
            Some(inst) => {
                tx.copy(text(&inst.origin));
                self.settings_note = Some(done.into());
            }
            None => self.settings_note = Some(ACTION_FAILED.into()),
        }
    }

    pub fn copy_connection_link(&mut self, tx: &mut Tx) {
        self.copy_for_workspace(tx, mcp_url, "Copied to clipboard");
    }

    pub fn copy_mcp_config(&mut self, tx: &mut Tx) {
        self.copy_for_workspace(tx, mcp_config_json, "MCP config copied.");
    }

    fn cli_helper(&self) -> Option<BusSpawnSpec> {
        let env = std::env::vars().collect();
        installed_helper_spec(self.bus_home.as_deref()?, &[], &env).ok()
    }

    /// Whether this is an installed app with its Desktop helper in place. Reads the disk,
    /// so the view uses the cached `cli_ready`.
    pub fn refresh_cli_ready(&mut self) {
        self.cli_ready =
            self.cli_app_exe.is_some() && self.cli_bin_dir.is_some() && self.cli_helper().is_some();
    }

    pub fn install_cli(&mut self) {
        let (Some(bin), Some(app), Some(bus)) = (
            self.cli_bin_dir.as_deref(),
            self.cli_app_exe.as_deref(),
            self.cli_helper(),
        ) else {
            return;
        };
        self.settings_note = Some(match install_cli_tools(bin, app, &bus) {
            Ok(()) => format!("CLI tools installed in {}.", cli_bin_label()),
            Err(_) => INSTALL_FAILED.into(),
        });
    }
}
