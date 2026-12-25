# Open Artifacts Desktop: Rune Native Shell (`apps/desktop-rune`)

Phases 1 and 2 of the Electron to [`anomalyco/rune`](https://github.com/anomalyco/rune) migration (GitHub issue [`#4997`](https://github.com/open-artifacts-ai/open-artifacts/issues/4997); architecture plan, spike findings, and visual proof published at [`hq.open-artifacts.app/a/5BUdUgXTUfBwSmbs`](https://hq.open-artifacts.app/a/5BUdUgXTUfBwSmbs)).

`apps/desktop-rune/` lives cleanly alongside `apps/desktop/` (Electron) with **no `package.json`** so `pnpm typecheck`, Biome, and Electron CI stay 100% untouched throughout phased cutover.

## What Phase 1 + Phase 2 Ship

- **Single-Process Native Studio Shell (`src/ui/`, `src/theme.rs`):**
  - Exact Open Artifacts Studio palette and tokens ported from `packages/ui/src/tokens/tokens.css` (Light + Dark).
  - Frameless 40px `Titlebar` with `El::window_drag()`, Back/Forward history, Multi-Instance Switcher (`#oa-instance-switch`), pinned Home tab, `<=5` artifact tabs with dirty/failed indicators, `+N ▾` overflow popover, live `oa-bus` / Update Ready pill, `⌘K` Quick Open palette, floating `⌘F` Find bar, Settings (`Instances`, `AI apps`, `Synced folders`, `General`), Sign-In screen, Quit Guard modal, and multi-instance Tray Popover.
- **Multi-Instance Isolation (`src/origins.rs`, `src/instances.rs`, `src/tabs.rs`):**
  - Byte-compatible with `packages/desktop-core` (`instances.json` v2 + legacy `instance-origin.json` migration, deterministic `persist:oa-<sha256[..24]>` partitions, canonical HTTPS origin validation, duplicate rejection, pending-changes guard on sign-out/remove, per-connector access grants where new instances default unchecked).
  - `SharedWindowSpec` secondary pinned instance windows (`Open <host> in new window`).
- **Live Auth, OS Keychain & PKCE Loopback (`src/auth.rs`, `src/credentials.rs`):**
  - Real S256 PKCE handoff (`rune-rand` CSPRNG + `rune-base64`), ephemeral `127.0.0.1` loopback HTTP callback server, strict deep-link `AuthCallback` single-use state/expiry/origin binding (`assert_oauth_callback_origin_match`), and `POST /auth/desktop/token` exchange with host-only `__Host-oa_session` cookie validation.
  - Per-instance OS keychain storage via `rune::credentials` (`Credentials::system()` live, `Credentials::memory()` in headless CI/tests); bearer tokens are never persisted in `instances.json`.
- **Platform Native WebView Adapter Architecture (`src/webview.rs`, `src/webview_platform/`):**
  - Core crate stays 100% `#![forbid(unsafe_code)]` with shared fail-closed `WebViewPolicyEngine` (fail-closed CSP until observed, navigation/window-open guards, subframe permission denial, strict top-frame `WorkspaceBridgeRequest` dispatch).
  - `HeadlessWebViewBackend` (fully tested on Linux CI) plus platform adapters for macOS (`WKWebView` + `WKWebsiteDataStore(forIdentifier:)`), Windows (WebView2 + `NativeView::dcomp_visual()`), and Linux (WebKitGTK X11 / WPE Wayland).
- **Bundled `oa-bus` & Local-Sync Sidecar Supervision (`src/bus_bridge.rs`):**
  - Realpath symlink containment (`verify_contained_path`), cross-platform env sanitizer (`sanitize_bus_env` with Windows case-insensitive allowlist), live child-process supervision (`LiveSidecarSupervisor` with capped exponential backoff and graceful shutdown), and bounded (`MAX_LINE_BYTES = 4 MiB`, `v == Some(1)`) Unix socket and Windows named-pipe HMAC-authenticated `status` framing.
- **Verified Auto-Updater (`src/updater.rs`):**
  - Wired to `rune-update` (`ElectronYamlFeed` adapter + `VerifiedBodyReader` SHA-512/SHA-256 verification + `rune_update::machine` lifecycle transitions) with mock-server integration tests.
- **Path-Filtered Rust CI (`.github/workflows/desktop-rune.yml`):**
  - Runs `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and `cargo test` on `ubuntu-latest` only when `apps/desktop-rune/**` or `.github/workflows/desktop-rune.yml` changes.

## Commands

```bash
# Run unit, security, live loopback/socket/sidecar, updater & headless Rune Runtime tests
cargo test --manifest-path apps/desktop-rune/Cargo.toml

# Lint with strict zero-warning Clippy
cargo clippy --manifest-path apps/desktop-rune/Cargo.toml --all-targets -- -D warnings

# Verify formatting
cargo fmt --manifest-path apps/desktop-rune/Cargo.toml --check

# Render headless PNG + element-tree JSON snapshots (no display server required)
cargo run --manifest-path apps/desktop-rune/Cargo.toml -- \
  --snap shots/workspace-light.png \
  --tree shots/workspace-light.json \
  --scene workspace-light --size 1280x800 --scale 2
```
