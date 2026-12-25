# Open Artifacts Desktop — Rune Native Shell (`apps/desktop-rune`)

Phase 1 of the Electron → [`anomalyco/rune`](https://github.com/anomalyco/rune) migration (GitHub issue [`#4997`](https://github.com/open-artifacts-ai/open-artifacts/issues/4997); full architecture plan, spike findings & 16-shot visual proof published at [`hq.open-artifacts.app/a/5BUdUgXTUfBwSmbs`](https://hq.open-artifacts.app/a/5BUdUgXTUfBwSmbs)).

Phase 1 is a **non-installable parallel foundation** built cleanly alongside `apps/desktop/` (Electron) so `pnpm typecheck`, Biome, and Electron CI stay 100% green throughout phased cutover. Full Electron side-by-side visual parity proof is required before dogfood builds ship in Phase 2.

## What Phase 1 Ships

- **Single-Process Native Studio Shell (`src/ui/`, `src/theme.rs`):**
  - Exact Open Artifacts Studio palette & tokens ported from `packages/ui/src/tokens/tokens.css` (Light + Dark).
  - Frameless 40px `Titlebar` with `El::window_drag()`, Back/Forward history, Multi-Instance Switcher (`#oa-instance-switch`), pinned Home tab, `<=5` artifact tabs with dirty/failed indicators, `+N ▾` overflow popover, live `oa-bus` / Sync pill, `⌘K` Quick Open palette, floating `⌘F` Find bar (no secondary Electron `WebContentsView`!), Settings (`Instances`, `AI apps`, `Synced folders`, `General`), Sign-In screen, Quit Guard modal, and multi-instance Tray Popover.
- **Multi-Instance Isolation (`src/origins.rs`, `src/instances.rs`, `src/tabs.rs`):**
  - Byte-compatible with `packages/desktop-core` (`instances.json` v2 + legacy `instance-origin.json` migration, deterministic `persist:oa-<sha256[..24]>` partitions, canonical HTTPS origin validation, duplicate rejection, pending-changes guard on sign-out/remove, per-connector access grants where new instances default unchecked).
  - `SharedWindowSpec` secondary pinned instance windows (`Split Window` / `Open <host> in new window`).
- **Sandboxed Artifact & Workspace WebView Story (`src/webview.rs`):**
  - Wraps Rune's `El::native_view` (`NativeView`, implementing `HasWindowHandle` + `HasDisplayHandle`), suppressing the native webview whenever overlays/modals open.
  - Enforces `decide_navigation`, `decide_window_open`, `content_origins_from_csp` (`*.open-artifacts.page`), `guard_content_permission`, and main-frame-only `WorkspaceBridgeRequest` authorization (`workspace:request` parity).
  - Maps `persist:oa-<hash>` to isolated OS storage specs (`WKWebsiteDataStore(forIdentifier:)` on macOS, `CoreWebView2Environment` `userDataFolder` on Windows, `WebKitWebsiteDataManager` / WPE data dir on Linux).
- **Bundled `oa-bus` Bridge (`src/bus_bridge.rs`):**
  - `verify_contained_path` (realpath symlink containment), `sanitize_bus_env`, `BusSupervisorMachine` capped exponential backoff, and a native Unix-domain socket JSON-line `status` probe compatible with `packages/bus-ipc`.

## Commands

```bash
# Run unit, security, live socket & headless Rune Runtime tests
cargo test --manifest-path apps/desktop-rune/Cargo.toml

# Lint with strict zero-warning Clippy
cargo clippy --manifest-path apps/desktop-rune/Cargo.toml --all-targets -- -D warnings

# Render headless PNG + element-tree JSON snapshots (no display server required!)
cargo run --manifest-path apps/desktop-rune/Cargo.toml -- \
  --snap shots/workspace-light.png \
  --tree shots/workspace-light.json \
  --scene workspace-light --size 1280x800 --scale 2

# List all 17 built-in headless visual scenes (including opt-in `workspace-debug`)
cargo run --manifest-path apps/desktop-rune/Cargo.toml -- --list-scenes
```

## Migration Phases

1. **Phase 1 (This PR):** Bootable Rune shell, Studio chrome, multi-instance registry & UI, tab manager, `NativeView` webview security/partition contract, native `oa-bus` socket probe & supervisor, headless PNG visual verification suite.
2. **Phase 2:** Live OS webview backends inside `NativeView` (`WKWebView` on macOS, `WebView2` via `dcomp_visual()` on Windows, WPE/X11 WebKit on Linux), loopback S256 PKCE OAuth + `rune::credentials` keychain exchange, live `@oa/local-sync` + connector sidecar bridge, and live E2E parity suite.
3. **Phase 3:** `rune bundle` signed/notarized `.dmg` / MSIX / `.deb` / AppImage pipelines, `rune-update` Ed25519 self-updater (with `ElectronYamlFeed` upgrade bridge), dogfood rollout behind feature flag, and Electron retirement.
