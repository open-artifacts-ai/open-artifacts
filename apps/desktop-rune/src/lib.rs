//! Open Artifacts Desktop (Rune) core library:
//! - Canonical origin policy, CSP parser, partition hashes, and navigation guards (`origins`)
//! - Multi-instance registry compatible with Electron `instances.json` v2 (`instances`)
//! - Strictly isolated per-instance tab manager & Quit Guard (`tabs`)
//! - Per-instance OS keychain storage via `rune::credentials` (`credentials`)
//! - System-browser S256 PKCE handoff, loopback HTTP callback server, and deep-link binding (`auth`)
//! - Native OS WebView slot (`El::native_view`) & workspace bridge allowlist (`webview`)
//! - Platform native WebView adapter architecture (`webview_platform`: Headless, macOS, Windows, Linux)
//! - Contained `oa-bus` & local-sync sidecar supervisor + Unix/Windows IPC probe (`bus_bridge`)
//! - Single-instance lock & authenticated deep-link IPC forwarding (`single_instance`)
//! - Day-One Context Bootstrap import (`memory_bootstrap`)
//! - Local folder sync and its background HTTPS uploader (`folder_sync`, `sync_transport`)
//! - `rune-update` (`ElectronYamlFeed`) verified auto-updater controller (`updater`)
//! - Native Studio chrome, multi-instance UI, overlays, and desktop hooks
//! - The `Updates` and `Advanced` Settings actions (`advanced_actions`) (`theme`, `state`, `desktop`, `ui`)

#![forbid(unsafe_code)]

pub mod advanced_actions;
pub mod app_menu;
pub mod auth;
pub mod bus_bridge;
pub mod credentials;
pub mod desktop;
pub mod folder_poller;
pub mod folder_sync;
pub mod folder_watcher;
pub mod folder_write;
pub mod instances;
pub mod memory_bootstrap;
pub mod notifications;
pub mod origins;
pub mod shell_actions;
pub mod single_instance;
pub mod state;
pub mod sync_transport;
pub mod tabs;
pub mod theme;
pub mod tls;
pub mod ui;
pub mod update_install;
pub mod updater;
pub mod webview;
pub mod webview_platform;
mod workspace_actions;
pub mod workspace_address;

#[cfg(test)]
mod tests;

#[cfg(test)]
mod tests_phase4;

#[cfg(test)]
mod tests_phase5;

#[cfg(test)]
mod tests_phase6;
#[cfg(test)]
mod tests_phase7;

#[cfg(test)]
mod tests_phase8;

#[cfg(test)]
mod tests_phase9;

#[cfg(test)]
mod tests_phase10;
