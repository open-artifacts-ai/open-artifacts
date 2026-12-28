# Tart macOS Staging QA Harness

Repeatable manual QA workflow for testing **Open Artifacts Desktop** against staging (`https://signup.open-artifacts-staging.app` and `https://<slug>.open-artifacts-staging.app`) on clean Apple Silicon macOS VMs using [Tart](https://tart.run/).

Every QA run starts from a golden VM that has **no Xcode Command Line Tools** and **no Homebrew** installed so macOS CLT stub regressions (such as `#6057`) are caught immediately on every run.

## Prerequisites

- **Host machine:** Apple Silicon Mac (`arm64`) running macOS 13+.
- **Tart CLI on the host:** `brew install cirruslabs/cli/tart` (Homebrew on the **host** is fine; never install Homebrew inside the VM).
- **Tools on the host:** `curl`, `shasum` (built into macOS), and `node` or `python3`.
- **Staging reset credentials (only when using `reset-staging-qa.sh` or `run --reset-staging`):**
  - `OA_STAGING_ADMIN_TOKEN` — staging operator bearer token (`oat_...`) with `installs:read`, `installs:write`, `installs:delete` scopes for `https://api.open-artifacts-staging.app/v1`.
  - `OA_STAGING_ADMIN_SESSION` — staging admin browser session cookie value (`__Host-oa-admin` sid from a sign-in within the last 10 minutes) for `https://admin.open-artifacts-staging.app/api/v1`. Required by the staging platform to purge a soft-deleted (`deleting`) install.

## Desktop Staging Signup Override (`OA_DESKTOP_ENV=staging`)

Open Artifacts Desktop defaults strictly to production (`https://signup.open-artifacts.app` and `https://<slug>.open-artifacts.app`). Setting the exact trimmed environment variable `OA_DESKTOP_ENV=staging` opts into staging (`https://signup.open-artifacts-staging.app` and `https://<slug>.open-artifacts-staging.app`) — including in signed packaged `.dmg` builds. Any other value (unset, empty, `"production"`, or arbitrary host/URL strings) falls back strictly to production, and cross-environment prod/staging origins are always rejected.

The `run` subcommand stages `launch-oa-staging.command` and `launch-oa-staging.sh` into the VM shared folder so launching Desktop with `OA_DESKTOP_ENV=staging` is one double-click.

## Workflow: `init-base -> init-golden -> run -> snapshot / clean`

### 1. Pull the clean vanilla base VM (one-time)

```bash
scripts/qa/tart-desktop-staging.sh init-base
```

Pulls `ghcr.io/cirruslabs/macos-sequoia-vanilla:latest` into `oa-clean-base` (no Xcode CLT, no Homebrew). Override with `--image <ref>` or `--vm <name>`.

### 2. Build and seal the golden VM (one-time)

```bash
scripts/qa/tart-desktop-staging.sh init-golden
```

Clones `oa-clean-base` -> `oa-qa-golden`, stages two scripts into `/Volumes/My Shared Files/oa-qa/`, and opens the Tart GUI:

1. **`provision-golden-apps.sh`** — automatically installs all **9 supported coding & AI apps** using official HTTPS macOS `arm64` installers, built-in BSD tools (`curl`, `hdiutil`, `ditto`, `unzip`, `tar`, `shasum`), and a SHA-256-verified standalone Node.js LTS `arm64` tarball (`~/.local/node`) — **zero Homebrew and zero Xcode CLT**:

| Category | App flag (`--apps`) | Install mechanism | Manual fallback |
| --- | --- | --- | --- |
| Desktop AI | `antigravity` | Direct macOS arm64 archive -> `/Applications` | <https://antigravity.google/download> |
| Desktop AI | `claude-desktop` | Direct macOS DMG -> `/Applications` | <https://claude.com/download> |
| Desktop AI | `chatgpt` | Direct macOS DMG -> `/Applications` | <https://openai.com/chatgpt/download/> |
| Editor | `vscode` | Direct macOS arm64 ZIP -> `/Applications` | <https://code.visualstudio.com/download> |
| Editor | `cursor` | Direct macOS arm64 archive -> `/Applications` | <https://cursor.com/download> |
| Editor | `windsurf` | Stable arm64 update feed -> `/Applications` | <https://windsurf.com/download> |
| CLI harness | `claude-code` | Native installer (`https://claude.ai/install.sh`) -> `~/.local/bin` | <https://code.claude.com/docs/en/setup> |
| CLI harness | `codex` | Standalone Node.js `npm install -g @openai/codex` -> `~/.local/bin/codex` | <https://developers.openai.com/codex/cli/> |
| CLI harness | `opencode` | Official installer (`https://opencode.ai/install`) or standalone Node.js npm | <https://opencode.ai> |

Optional `init-golden` flags:
- `--apps <csv>`: install only a subset (e.g. `--apps antigravity,claude-desktop,chatgpt,claude-code`). Unknown app names are rejected.
- `--skip-apps`: skip staging `provision-golden-apps.sh` if you prefer installing apps manually.
- `--strict`: abort `provision-golden-apps.sh` immediately on the first vendor URL failure instead of continuing with a manual-fallback summary.
- Vendor URL overrides inside the VM: `OA_QA_URL_ANTIGRAVITY`, `OA_QA_URL_CLAUDE_DESKTOP`, `OA_QA_URL_CHATGPT`, `OA_QA_URL_VSCODE`, `OA_QA_URL_CURSOR`, `OA_QA_URL_WINDSURF`.

2. **`verify-golden-clean.sh`** — run inside the VM right before shutting down to seal `oa-qa-golden`. Verifies:
   - `xcode-select -p` still fails (non-zero) and `/Library/Developer/CommandLineTools` & `/var/db/xcode_select_link` are absent.
   - No Homebrew (`/opt/homebrew`, `/usr/local/Homebrew`) is installed.
   - No Open Artifacts Desktop app, app support folder, `~/.oa-bus`, or Open Artifacts MCP entries exist.

Once `verify-golden-clean.sh` passes, shut down macOS inside the VM. `oa-qa-golden` is now sealed and reusable.

### 3. Run a clean staging QA session

Using the latest published R2 Desktop release (verifies SHA-256 checksum before staging):

```bash
scripts/qa/tart-desktop-staging.sh run \
  --fetch-latest \
  --staging-host qa-desktop.open-artifacts-staging.app
```

Or using a local `.dmg` build, with optional server-side staging workspace reset:

```bash
OA_STAGING_ADMIN_SESSION="<sid>" \
scripts/qa/tart-desktop-staging.sh run \
  --dmg ./apps/desktop/release/Open-Artifacts-0.687.0-mac-arm64.dmg \
  --staging-host qa-desktop.open-artifacts-staging.app \
  --reset-staging
```

Inside the VM (`/Volumes/My Shared Files/oa-qa/`):
1. Mount the staged `.dmg` and drag **Open Artifacts.app** into `/Applications`.
2. Double-click **`launch-oa-staging.command`** (or run `bash "/Volumes/My Shared Files/oa-qa/launch-oa-staging.sh"`).
3. To capture redacted logs, `~/.oa-bus` state, connector config status, and filesystem-only CLT status at any point:
   ```bash
   bash "/Volumes/My Shared Files/oa-qa/collect-oa-diagnostics.sh"
   ```

### 4. Snapshot a bug repro or clean up

Preserve an interesting failure state:

```bash
scripts/qa/tart-desktop-staging.sh snapshot connector-mcp-bug-01
# Creates VM: oa-repro-connector-mcp-bug-01
```

Delete the ephemeral run VM when finished:

```bash
scripts/qa/tart-desktop-staging.sh clean
```

## Staging QA Workspace Reset (`reset-staging-qa.sh`)

```bash
# Dry-run validation
scripts/qa/reset-staging-qa.sh --host qa-desktop.open-artifacts-staging.app --dry-run

# Delete + purge existing staging QA install (leaves clean state for self-serve signup)
OA_STAGING_ADMIN_SESSION="<sid>" \
scripts/qa/reset-staging-qa.sh --host qa-desktop.open-artifacts-staging.app

# Delete + purge + recreate an admin-provisioned staging install
OA_STAGING_ADMIN_SESSION="<sid>" \
scripts/qa/reset-staging-qa.sh \
  --host qa-desktop.open-artifacts-staging.app \
  --recreate \
  --recreate-slug qa-desktop-02 \
  --owner-email qa@example.com
```

### Guardrails & Platform Notes

- **Staging-only enforcement:** `reset-staging-qa.sh` strictly rejects any host not matching `<slug>.open-artifacts-staging.app`, rejects reserved staging platform hosts (`signup`, `admin`, `api`, `auth`, `hq`, etc.), rejects any control-plane origin other than `https://api.open-artifacts-staging.app` and `https://admin.open-artifacts-staging.app`, and verifies `GET /me` reports `env === "staging"` before mutating anything.
- **Purge policy:** Soft-deleting an install works with either `OA_STAGING_ADMIN_TOKEN` or `OA_STAGING_ADMIN_SESSION`; purging a `deleting` install requires `OA_STAGING_ADMIN_SESSION` from a fresh (<10 min) admin sign-in.
- **Slug cooldown:** Purged slugs have a 2-minute unmap settle window and (for admin creates or other accounts) a 30-day reuse cooldown. Pass `--recreate-slug <fresh-slug>` for immediate admin recreation, or sign up again with the same self-serve Google account after the 2-minute settle window.
- **Secret hygiene:** Auth tokens and session cookies are passed to `curl` only via `--config -` on stdin (never on command-line argv) and are scrubbed from error output.
