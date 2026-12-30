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

Open Artifacts Desktop defaults strictly to production (`https://signup.open-artifacts.app` and `https://<slug>.open-artifacts.app`). Setting the exact trimmed environment variable `OA_DESKTOP_ENV=staging` scopes the Desktop **signup handoff, chrome external signup popup allowlist, and provisioned callback workspace host** to staging (`https://signup.open-artifacts-staging.app` and `https://<slug>.open-artifacts-staging.app`) — including in signed packaged `.dmg` builds. Any other value (unset, empty, `"production"`, or arbitrary host/URL strings) falls back strictly to production, and cross-environment prod/staging signup origins are rejected. Manual workspace URL sign-in still allows connecting to any explicit HTTPS workspace URL.

The `run` subcommand stages `launch-oa-staging.command` and `launch-oa-staging.sh` into the VM shared folder so launching Desktop with `OA_DESKTOP_ENV=staging` is one double-click.

## Workflow: `init-base -> init-golden -> run -> snapshot / clean`

### 1. Pull the clean vanilla base VM (one-time)

```bash
scripts/qa/tart-desktop-staging.sh init-base
```

Pulls `ghcr.io/cirruslabs/macos-sequoia-vanilla:latest` into `oa-clean-base` (no Homebrew). Override with `--image <ref>` or `--vm <name>`.

> **Note on Xcode CLT in `macos-sequoia-vanilla`:** Cirrus Labs' `vanilla-sequoia.pkr.hcl` template installs Xcode Command Line Tools (`/Library/Developer/CommandLineTools`) during image build so Ansible can run `system-updater`, and leaves CLT installed. Strip it inside the VM during `init-golden` (`sudo rm -rf /Library/Developer/CommandLineTools /var/db/xcode_select_link && sudo xcode-select --reset`) before running `provision-golden-apps.sh` and `verify-golden-clean.sh` so `oa-qa-golden` stays genuinely CLT-free for `#6057` testing.

### 2. Build and seal the golden VM (one-time)

```bash
scripts/qa/tart-desktop-staging.sh init-golden
```

Clones `oa-clean-base` -> `oa-qa-golden-staging` (an atomic staging VM), stages two scripts into `/Volumes/My Shared Files/oa-qa/`, opens the Tart GUI, and promotes `oa-qa-golden-staging` -> `oa-qa-golden` **only after** `verify-golden-clean.sh` passes:

1. **`provision-golden-apps.sh`** — automatically installs all **9 supported coding & AI apps** using official HTTPS macOS `arm64` installers (with hop-by-hop vendor host allowlisting, expected `.app` bundle + `codesign --verify` checks, and ZIP path-traversal/symlink checks), built-in BSD tools (`curl -q`, `hdiutil`, `ditto`, `unzip`, `tar`, `shasum`), and a SHA-256-verified standalone Node.js LTS `arm64` tarball (`~/.local/node`) — **zero Homebrew, zero Xcode CLT, and zero `curl | sh` remote scripts**. Logs baseline CLT status before provisioning and checks CLT status after every step (including standalone Node.js and each app) so any offending step is identified immediately:

| Category | App flag (`--apps`) | Expected bundle / package | Manual fallback |
| --- | --- | --- | --- |
| Desktop AI | `antigravity` | `Antigravity.app` -> `/Applications` | <https://antigravity.google/download> |
| Desktop AI | `claude-desktop` | `Claude.app` -> `/Applications` | <https://claude.com/download> |
| Desktop AI | `chatgpt` | `ChatGPT.app` -> `/Applications` | <https://openai.com/chatgpt/download/> |
| Editor | `vscode` | `Visual Studio Code.app` -> `/Applications` | <https://code.visualstudio.com/download> |
| Editor | `cursor` | `Cursor.app` -> `/Applications` | <https://cursor.com/download> |
| Editor | `windsurf` | `Windsurf.app` -> `/Applications` | <https://windsurf.com/download> |
| CLI harness | `claude-code` | Standalone Node.js `npm install -g @anthropic-ai/claude-code` -> `~/.local/bin/claude` | <https://code.claude.com/docs/en/setup> |
| CLI harness | `codex` | Standalone Node.js `npm install -g @openai/codex` -> `~/.local/bin/codex` | <https://developers.openai.com/codex/cli/> |
| CLI harness | `opencode` | Standalone Node.js `npm install -g opencode-ai` -> `~/.local/bin/opencode` | <https://opencode.ai> |

Optional `init-golden` flags:
- `--apps <csv>`: install only a subset (e.g. `--apps antigravity,claude-desktop,chatgpt,claude-code`). Unknown, duplicate, or multiline values are rejected.
- `--skip-apps`: skip staging `provision-golden-apps.sh` if you prefer installing apps manually.
- `--strict`: abort `provision-golden-apps.sh` immediately on the first vendor failure instead of continuing with a manual-fallback summary.
- Vendor URL overrides inside the VM (`OA_QA_URL_*`) are strictly validated against each vendor's official HTTPS host allowlist.

2. **`verify-golden-clean.sh`** — run inside the VM right before shutting down. Verifies:
   - `xcode-select -p` still fails (non-zero) and `/Library/Developer/CommandLineTools` & `/var/db/xcode_select_link` are absent.
   - No Homebrew (`/opt/homebrew`, `/usr/local/Homebrew`) is installed.
   - No Open Artifacts Desktop app, app support folder, `~/.oa-bus`, or Open Artifacts MCP entries exist (checking both `~/.gemini/config/mcp_config.json` and legacy `~/.gemini/antigravity/mcp_config.json` plus all other connector configs).
   - Writes `golden-verified.ok` into the shared folder so the host promotes `oa-qa-golden-staging` -> `oa-qa-golden` on VM shutdown.

### 3. Run a clean staging QA session

Using the latest published Desktop release (`downloads.open-artifacts.com/desktop/desktop-release.json` primary, falling back to paginated GitHub Releases API `per_page=100` up to 5 pages via `Link` `rel="next"` until a `-desktop` release with `mac-arm64.dmg` + `.sha256` is found — redirect-allowlisted + SHA-256 verified before staging):

```bash
scripts/qa/tart-desktop-staging.sh run \
  --fetch-latest \
  --staging-host qa-desktop.open-artifacts-staging.app
```

Or using a local `.dmg` build, with optional server-side staging workspace reset (runs only after all local preflight checks and DMG verification succeed):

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
3. To capture structural allowlist-only diagnostics (OS version, filesystem-only CLT status, Desktop version/codesign, log & `~/.oa-bus` file metadata only, and connector MCP server names only — never raw logs, tokens, env, or headers):
   ```bash
   bash "/Volumes/My Shared Files/oa-qa/collect-oa-diagnostics.sh"
   ```
   When the VM exits, any `oa-diagnostics-*.txt` files are automatically preserved (`chmod 600`) into `--diagnostics-dir` (default: `${TMPDIR:-/tmp}/oa-qa-diagnostics`) before the ephemeral shared dir is cleaned up.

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
  --owner-email qa@example.com \
  --tier trial
```

### Guardrails & Platform Notes

- **Staging-only enforcement:** `reset-staging-qa.sh` strictly rejects any host not matching `<slug>.open-artifacts-staging.app`, rejects reserved staging platform hosts (`signup`, `admin`, `api`, `auth`, `hq`, etc.), rejects any control-plane origin other than `https://api.open-artifacts-staging.app` and `https://admin.open-artifacts-staging.app`, validates `--tier` (`trial|team|business`) before any mutation, and verifies `GET /me` reports `env === "staging"` before mutating anything.
- **Contract parity:** Paginates `GET /installs` via `nextCursor`, polls jobs until `status === "done"` (inspecting `lastErrorCode` on `"failed"`), and checks `GET /slugs/:slug` for `status === "ok"`.
- **Purge policy:** Purging an `active`, `suspended`, or `deleting` install requires `OA_STAGING_ADMIN_SESSION` from a fresh (<10 min) admin sign-in (preflighted before soft-deleting so an install is never left half-deleted); purging a `failed` install works with either `OA_STAGING_ADMIN_TOKEN` or `OA_STAGING_ADMIN_SESSION`.
- **Slug cooldown:** Purged slugs have a 2-minute unmap settle window and (for admin creates or other accounts) a 30-day reuse cooldown. Pass `--recreate-slug <fresh-slug>` for immediate admin recreation, or sign up again with the same self-serve Google account after the 2-minute settle window.
- **Secret hygiene:** `curl -q` disables `~/.curlrc`, auth tokens/cookies/CSRF values go only via `--config -` on stdin (never argv), JSON payloads pass to Node/Python exclusively on stdin (never argv), and errors log only allowlisted structured fields.
