//! Open Artifacts Desktop (Rune) core library:
//! - Canonical origin policy, CSP parser, partition hashes, and navigation guards (`origins`)
//! - Multi-instance registry compatible with Electron `instances.json` v2 (`instances`)
//! - Strictly isolated per-instance tab manager & Quit Guard (`tabs`)
//! - Native OS WebView slot (`El::native_view`) & workspace bridge allowlist (`webview`)
//! - Contained `oa-bus` runtime spawner, backoff supervisor, and Unix socket probe (`bus_bridge`)
//! - Native Studio chrome, multi-instance UI, overlays, and desktop hooks (`theme`, `state`, `desktop`, `ui`)

#![forbid(unsafe_code)]

pub mod bus_bridge;
pub mod desktop;
pub mod instances;
pub mod origins;
pub mod state;
pub mod tabs;
pub mod theme;
pub mod ui;
pub mod webview;

#[cfg(test)]
mod tests;
