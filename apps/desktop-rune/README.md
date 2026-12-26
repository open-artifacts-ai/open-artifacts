# Open Artifacts Desktop: Rune Native Shell (`apps/desktop-rune`)

Phases 1, 2, and 3 of the Electron to [`anomalyco/rune`](https://github.com/anomalyco/rune) migration (GitHub issue [`#4997`](https://github.com/open-artifacts-ai/open-artifacts/issues/4997); architecture plan, spike findings, and visual proof published at [`hq.open-artifacts.app/a/5BUdUgXTUfBwSmbs`](https://hq.open-artifacts.app/a/5BUdUgXTUfBwSmbs)).

`apps/desktop-rune/` lives cleanly alongside `apps/desktop/` (Electron) with **no `package.json`** so `pnpm typecheck`, Biome, and Electron CI stay 100% untouched throughout phased cutover.

## What Phase 1 + Phase 2 + Phase 3 Ship

- **Single-Process Native Studio Shell (`src/ui/`, `src/theme.rs`):**
  - Exact Open Artifacts Studio palette and tokens ported from `packages/ui/src/tokens/tokens.css` (Light + Dark).
  - Frameless 40px `Titlebar` with `El::window_drag()`, Back/Forward history, Multi-Instance Switcher (`#oa-instance-switch`), pinned Home tab, `<=5` artifact tabs with dirty/failed indicators, `+N ▾` overflow popover, live `oa-bus` / Update Ready pill, `⌘K` Quick Open palette, floating `⌘F` Find bar, Settings (`Instances`, `AI apps`, `Synced folders`, `General` with 3-way `System` / `Light` / `Dark` Appearance picker), Sign-In screen, 3-step Desktop-first Onboarding screen, Untrusted Handoff Origin Confirmation modal, Quit Guard modal, and multi-instance Tray Popover.
- **Desktop-First Onboarding Handoff (`src/auth.rs`, `src/state.rs`, `src/desktop.rs`, `#5851` / `#5898`):**
  - Strict `open-artifacts://handoff?origin=...&code=...` parser enforcing HTTPS-only canonical origins (loopback HTTP in dev only), exact two-parameter allowlist, `[A-Za-z0-9_-]{32,128}` single-use codes, replay protection, active-workspace anti-hijack blocking, explicit confirmation modal for untrusted non-configured origins, redirect-refusing `POST /auth/desktop/token` (`grant_type=handoff_code`) exchange, and clean transition into the 3-step Desktop-first onboarding screen.
- **Two-Way Appearance / Theme Sync (`src/theme.rs`, `src/webview.rs`, `src/webview_platform/`, `#4657` / `#5888`):**
  - Atomic `0o600` symlink-refusing per-profile `theme-preference` persistence (`ThemePreferenceStore`), write-first rollback with Retry recovery (`ThemeSyncController`), and focus-preserving two-way `themePreference` sync between Desktop Settings, native Rune `ColorScheme`, and embedded workspace webviews (`oa-desktop-theme` event + `WorkspaceBridgeRequest`).
- **Single-Instance Lock & Authenticated Deep-Link IPC + Tray Model (`src/single_instance.rs`, `src/desktop.rs`):**
  - Per-user `0o700` IPC directory + `0o600` Unix domain socket (and deterministic Windows named-pipe path `\\.\pipe\oa-desktop-<24hex>`), RFC 2104 HMAC-SHA256 frame authentication, FIFO nonce replay protection, strictly bounded reads (`MAX_IPC_FRAME_BYTES = 4096`), and strict `open-artifacts://` URL allowlisting with zero arbitrary command execution.
  - Pure `TrayMenuModel` projecting live instances (`switch:<instance_id>`), pending decisions, and helper status into Rune's native `Tray`.
- **Multi-Instance Isolation, OS Keychain & PKCE Loopback (`src/origins.rs`, `src/instances.rs`, `src/tabs.rs`, `src/credentials.rs`):**
  - Byte-compatible with `packages/desktop-core` (`instances.json` v2 + legacy `instance-origin.json` migration, deterministic `persist:oa-<sha256[..24]>` partitions, pending-changes guard on sign-out/remove, per-connector access grants, `SharedWindowSpec` secondary pinned instance windows, S256 PKCE loopback auth, and `rune::credentials` OS keychain storage).
- **Feature-Gated Native WebView Adapters (`Cargo.toml`, `src/webview.rs`, `src/webview_platform/`):**
  - Core crate stays 100% `#![forbid(unsafe_code)]` with shared fail-closed `WebViewPolicyEngine` (CSP observer, navigation/new-window delegates, subframe permission denial, strict top-frame `WorkspaceBridgeRequest` dispatch, and two-way theme sync).
  - Clean Cargo feature `native-webview` (default off on headless Linux so `cargo test` builds with zero GTK/WebKit headers) enabling target-OS AppKit/WebView2/Linux lifecycle & host-binding hooks verified in macOS and Windows CI.
- **Bundled `oa-bus` Sidecar Supervision & Verified Auto-Updater (`src/bus_bridge.rs`, `src/updater.rs`):**
  - Realpath symlink containment, cross-platform env sanitizer, live child-process supervision with zero-sleep Condvar backoff, bounded Unix socket / Windows named-pipe HMAC status framing, and `rune-update` (`ElectronYamlFeed` + SHA-512/SHA-256 verification).
- **Reproducible Packaging & Cross-Platform Path-Filtered Rust CI (`scripts/`, `.github/workflows/desktop-rune.yml`):**
  - Unsigned dogfood packagers for macOS (`scripts/package-mac.sh` -> `.app` + `.dmg` + `.sha256`) and Windows (`scripts/package-win.ps1` -> portable dir + `.zip` + `.sha256`) plus cross-platform `scripts/verify-packaging.sh` dry-run smoke check (zero secrets required).
  - Strictly path-filtered (`apps/desktop-rune/**` and `.github/workflows/desktop-rune.yml`) Rust CI across `ubuntu-latest`, `macos-latest`, and `windows-latest`.

## Phase 5: folder sync and presenter

- `src/folder_sync.rs`: per-instance folder registry (`synced-folders.json`, atomic `0o600`), a bounded scanner
  that never follows symlinks (path rules and limits ported from `packages/local-sync/src/safety.ts`), SHA-256
  change and conflict detection, and pause / resume / sync now / remove. Pending changes block quit, sign-out
  and instance removal.
- Presenter: `PresenterWindowSpec` (the rules of Electron's `presenterUrl`), the `open-presenter`,
  `open-external`, `copy-link` and `workspace-ready` bridge messages, and `mod+shift+p`, which waits for
  `workspace-ready`.

Not done yet:

- **Nothing uploads.** Sync now reports that upload is unavailable and the changes stay pending.
- The registry is not Electron's `local-sync.sqlite`; folders synced by the Electron app are not imported.
- No presenter window opens: the validated spec is recorded, and the webview adapters still only queue scripts.
- The web app does not see a `window.oaDesktop` object here, only `window.__oaDesktopBridge`.

## Phase 6

- **Settings** uses the shipped `SettingsView.tsx` frame: heading, the Account / Workspace /
  Desktop groups, and `Instances`, `AI apps`, `Synced folders`, `Startup & tray` as a top tab bar.
  Snapshot scenes: `tabs-<section>-<light|dark>`.
- **Folder sync** scans and uploads on one `oa-folder-sync` thread (`src/sync_transport.rs`).
  `HttpsFolderUploader` pushes over the same routes as `packages/local-sync`, HTTPS only (loopback
  HTTP in dev), no redirects. Markdown publishes as `markdown`, not as a live Doc. More than 5 removed files
  archive nothing. Quit, sign out and remove wait for a fresh scan.
- **`window.oaDesktop`** is injected into the top workspace document, and Presenter opens in its
  own window pinned to the instance.

## Phase 7: file watcher and pull sync

- **Watcher** (`src/folder_watcher.rs`, `notify`): active, unpaused folder roots are watched on one
  `oa-folder-watch` thread, debounced 250 ms (at most 5 s), and rescanned. Dot and `node_modules`
  paths, temp and lock files are ignored. It only rescans; it does not upload.
- **Sync now pulls first, then pushes.** A page changed or added on the web is written to disk
  (atomic, no symlinks, only over the bytes it expects; `src/folder_write.rs`).
- **Changed on both sides:** the local file is left as it is and the web's content is saved beside it
  as `name (conflict YYYY-MM-DD HH-MM).ext` (UTC). The file is not uploaded until that copy is
  deleted or renamed; then the local file becomes the next version. Electron does the reverse (web
  content takes the file name) and stamps local time.
- **Deleted on the web:** an unedited file is removed, an edited one is published again. A page moved
  to another folder, or more than 5 removals at once, keeps the files.

Limits:

- Subfolders of the workspace folder are not read.
- The watcher has no polling fallback; if the OS refuses a watch, that root is rescanned as before.
- A root that disappears and comes back is watched again at the next folder action.

## Phase 8: background sync, live Docs and multi-file pages

- **Background sync** (`src/folder_poller.rs`): every active, signed-in folder is pulled and pushed
  every 30 s on the folder worker, never two at once. A local edit or relocate syncs at once. While
  an instance is offline or answers 5xx the wait doubles up to 5 minutes, until a local edit, Sync
  now or another folder reaching the same instance. A failed background sync shows on its folder,
  not as a banner.
- **Live Docs** are pulled as `Title.md` from the latest saved version's `doc.md`. The server saves
  a version after two idle minutes, so typing shows up then (Electron reads the live Yjs state).
  Local edits to a Doc are not published; a later web change is saved as a conflict copy.
- **Multi-file pages** are pulled into a directory named after the page (at most 256 files and
  25 MiB; an unsafe file name refuses the whole page). Only the file types a folder syncs are
  written, so `.js` and `.css` are left out and reported. Files in such a directory are never
  published: local edits stay on this computer. Electron downloads only the entry file.

## Phase 9: Updates and Advanced settings

- **Updates** (`src/ui/settings_tabs.rs`): version and `Check for updates`, with checking, up to
  date, available and failed states. The check reads the release feed only and downloads nothing
  (`DesktopUpdateController::check_only`); installing an update is not wired yet.
- **Advanced**: helper status, `Switch workspace` (cancellable), `Sign out` (behind the
  pending-changes dialog), `Show logs` (opens `<bus home>/logs`), `Copy link` and
  `Copy MCP config` (the workspace `/mcp` address only, never a credential), and
  `Install CLI tools`. The last needs a release build and the Desktop helper, and never replaces
  an existing `oa` or `oa-bus`.
- **Switch workspace** (`src/ui/switch_ui.rs`, `src/workspace_address.rs`): the shipped card and
  address rules. Back, Cancel, Escape and opening Settings all end the pending browser sign-in.
- The six Settings tabs share one scrolling row; spacing follows `settings.css` and
  `instances.css` (Design check on PR #5950).

## Phase 10: update install, notifications, tray, menu and Find

- **Updates** (`src/update_install.rs`): `Download update` streams into a `0o600` file in
  `<data dir>/updates`, follows redirects only to the release hosts, checks the manifest's SHA-512
  as the bytes arrive, re-reads the file (SHA-256) before renaming it and again before `Restart to
  install`. The handoff runs no shell: `open` on macOS, the setup program on Windows, an AppImage
  swap with rollback on Linux. It waits behind the unsaved-changes guard.
- **Notifications** (`src/notifications.rs`): each signed-in workspace's desktop feed is read every
  30 s, as in the Electron app (`oa-bus` carries no interrupts). The first read is silent, the
  workspace preference is honored, bursts collapse to one, and a click opens that artifact.
- **Tray and menu** (`src/app_menu.rs`): the tray follows the current workspaces and counts; the
  menu has New Tab, Reload, Find and the other actions this shell supports.
- **Find** asks the webview (`window.find` in the native adapters).

Limits:

- No code signature is checked. The Electron app refuses to update unsigned; so must this one
  before it ships beyond dogfood.
- The release feed publishes the Electron app's files, and none for Linux. Installing one replaces
  nothing until this shell is what the feed ships; on macOS the archive is only opened.
- The update card under the titlebar pill shows no release notes, and does not promise restored
  tabs, which this shell does not have yet.
- There is no quick capture window. The `open:quick_capture` tray action opens Quick Open.
- Native webviews report no match counts, and `window.find` does not search sandboxed artifact
  frames.
- Notification actions (`Open tab`, `Snooze 1h`) are not offered.

## Phase 11: Release packaging & update feeds

- **Cross-platform packagers (`apps/desktop-rune/scripts/`):**
  - `package-macos.sh` (with `package-mac.sh` compat shim): builds `Open Artifacts.app` (`Contents/MacOS/open-artifacts-desktop`, `Contents/Info.plist` with `CFBundleURLTypes` for `open-artifacts://`, `LSMinimumSystemVersion` `13.0`, icon bundling, and optional `codesign` / `xcrun notarytool` hooks with ad-hoc unsigned fallback), emitting `Open-Artifacts-<version>-mac-<arch>.zip`, `.dmg` (when `hdiutil` is available on macOS), and `.sha256` sidecars.
  - `package-windows.ps1` (with `package-win.ps1` compat shim): stages Windows portable bundles and per-user installer staging (`install-per-user.ps1`, `register-protocol.reg` with `REG_EXPAND_SZ`, `installer-manifest.json`, optional Authenticode signing hook), emitting `Open-Artifacts-<version>-win-<arch>.zip` + `.sha256`.
  - `package-linux.sh`: builds a Linux AppDir (`AppRun`, `open-artifacts.desktop` with `MimeType=x-scheme-handler/open-artifacts;`, icon, `bundle-manifest.json`), deterministic `.tar.gz` and `.tar.zst` (when `zstd` is installed), plus `.AppImage` when `appimagetool` is present (falling back cleanly to `.tar.gz`/`.tar.zst`).
  - `stamp-version.mjs`: stamps the release semver into `Cargo.toml` and `Cargo.lock` prior to `cargo build --locked` in release CI so `env!("CARGO_PKG_VERSION")` matches the release tag instead of `0.1.0`.
- **Update feed & checksum generator (`apps/desktop-rune/scripts/generate-update-feed.mjs`):**
  - Pure Node (zero external dependencies) emitting block-style `latest-mac.yml`, `latest.yml`, and `latest-linux.yml` in `rune-update`'s `ElectronYamlFeed` schema (standard base64 SHA-512, exact byte `size`, `version`, `path`, `releaseDate`, optional `--base-url` HTTPS prefix) plus `SHA256SUMS.txt`. Rejects prerelease versions, path traversal, escaping symlinks, empty payloads, and corrupt `.sha256` sidecars.
- **Release workflow (`.github/workflows/desktop-rune-release.yml`):**
  - Runs on `v*-rune` tag pushes and manual `workflow_dispatch` from `main` (`tag`, `prerelease` default `true`, `dry_run` default `false`). Pins the exact tag/main commit (`source_sha`), stamps `Cargo.toml`/`Cargo.lock`, builds `--locked --release --features native-webview` binaries with a clean `target/` on `macos-15` (arm64), `macos-15-intel` (x64), `windows-latest` (x64), and `ubuntu-latest` (x64), generates and verifies `latest*.yml` + `SHA256SUMS.txt` in a read-only job, and publishes an unsigned preview GitHub Release with `--latest=false` (never displacing server `/releases/latest`), `--prerelease` (by default), and `--clobber`.

Current Phase 11 limits (tracked for post-Phase-11 cutover):

- **Unsigned previews:** `desktop-rune-release.yml` currently wires no Apple/Windows signing secrets; builds are unsigned previews (verify `SHA256SUMS.txt` before installing; on macOS clear quarantine with `xattr -dr com.apple.quarantine "Open Artifacts.app"`). Optional signing hooks exist in `package-macos.sh` and `package-windows.ps1`.
- **In-app auto-update is not yet wired to `v*-rune`:** `src/updater.rs` still reads `https://open-artifacts.com/desktop` (built by the landing site from signed Electron `v*-desktop` releases) and allowlists `vX.Y.Z-desktop[.N]` tags and `win-x64-setup.exe`. Keeping Rune on `v*-rune` prevents colliding with production Electron releases until cutover wires signed installers, Windows setup `.exe`, and Rune feed hosting.
- **Linux AppImage:** `ubuntu-latest` does not preinstall `appimagetool`, so CI ships `.tar.gz` and `.tar.zst` until `appimagetool` is added to the Linux release runner.
- **Archive determinism:** Linux `.tar.gz`/`.tar.zst` (GNU tar + `gzip -n`) and `zip`-based dry runs are byte-deterministic; live macOS `ditto`/`hdiutil` and Windows `Compress-Archive` embed filesystem timestamps.

## Commands

```bash
# Run unit, security, live loopback/socket/IPC/sidecar, updater & headless Rune Runtime tests
cargo test --manifest-path apps/desktop-rune/Cargo.toml
cargo test --manifest-path apps/desktop-rune/Cargo.toml --features native-webview

# Lint with strict zero-warning Clippy
cargo clippy --manifest-path apps/desktop-rune/Cargo.toml --all-targets -- -D warnings
cargo clippy --manifest-path apps/desktop-rune/Cargo.toml --all-targets --features native-webview -- -D warnings

# Verify formatting & packaging scripts
cargo fmt --manifest-path apps/desktop-rune/Cargo.toml --check
bash apps/desktop-rune/scripts/verify-packaging.sh

# Render headless PNG + element-tree JSON snapshots (no display server required)
cargo run --manifest-path apps/desktop-rune/Cargo.toml -- \
  --snap shots/workspace-light.png \
  --tree shots/workspace-light.json \
  --scene workspace-light --size 1280x800 --scale 2
```

## Dogfood builds

The `Desktop Rune (Rust)` workflow (also runnable by hand) uploads unsigned builds for 14 days:
`desktop-rune-macos-unsigned` (`.dmg`, zipped `.app`) and `desktop-rune-windows-unsigned`
(portable `.zip`), each with a `.sha256`. macOS quarantines unsigned downloads:
`xattr -dr com.apple.quarantine "Open Artifacts.app"`.

## Memory import and local connectors

- Scanning runs `oa-bus scan --memories` through the helper the Electron app installs at
  `<busHome>/runtime/desktop/`. Without it, Scan reports that it could not scan.
- HTTPS uses `rustls` with the system trust store (`src/tls.rs`); Rune has no public TLS connector.
- The pending import receipt is held in memory only; quitting forgets it. The receipt key is
  derived from the excerpts, so sending the same ones again is not charged twice. A new scan
  that finds different excerpts is a new, separately charged import.
- OpenCode sessions are not detected yet (they are stored in SQLite).
- The preview omits the truncated count, which the helper does not report.
- Local stdio connectors are read-only status. `oa-bus` alone launches them.
