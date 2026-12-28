#!/usr/bin/env bash
set -euo pipefail

# Repeatable Tart macOS Apple Silicon staging QA runner for Open Artifacts Desktop.
# Workflow: init-base -> init-golden -> run -> snapshot / clean

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR

readonly DEFAULT_BASE_IMAGE="ghcr.io/cirruslabs/macos-sequoia-vanilla:latest"
readonly DEFAULT_BASE_VM="oa-clean-base"
readonly DEFAULT_GOLDEN_VM="oa-qa-golden"
readonly DEFAULT_RUN_VM="oa-qa-run"
readonly DEFAULT_QA_STAGING_HOST="qa-desktop.open-artifacts-staging.app"
readonly DESKTOP_RELEASE_JSON_URL="https://downloads.open-artifacts.com/desktop/desktop-release.json"
readonly GITHUB_RELEASES_API_URL="https://api.github.com/repos/open-artifacts-ai/open-artifacts/releases?per_page=30"
readonly STAGING_SUFFIX=".open-artifacts-staging.app"

readonly RESERVED_STAGING_SLUGS_REGEX='^(www|api|admin|app|mail|status|docs|staging|content|auth|broker|login|sso|directory|signup|billing|provisioning|provisioner|admins|administrator|root|superuser|sysadmin|owner|team|staff|official|support|help|helpdesk|contact|security|abuse|trust|safety|legal|privacy|compliance|postmaster|hostmaster|webmaster|noreply|no-reply|info|smtp|imap|pop|mx|account|accounts|signin|sign-in|register|password|verify|oauth|id|identity|open-artifacts|openartifacts|artifacts|dashboard|console|cdn|assets|static|files|health|test|dev|internal|ns1|ns2|hq|oa)$'

readonly ALL_GOLDEN_APPS=(
  "antigravity"
  "claude-desktop"
  "chatgpt"
  "vscode"
  "cursor"
  "windsurf"
  "claude-code"
  "codex"
  "opencode"
)

usage() {
  cat <<'EOF'
Usage:
  scripts/qa/tart-desktop-staging.sh <subcommand> [options]

Repeatable macOS Apple Silicon Tart QA harness for testing Open Artifacts Desktop
against staging (OA_DESKTOP_ENV=staging) on a clean Mac with NO Xcode Command
Line Tools and NO Homebrew installed.

Subcommands:
  init-base [options]
    Pull a clean vanilla macOS Tart image (without Xcode Command Line Tools)
    into the base VM (default: oa-clean-base).
      --image <ref>         OCI image (default: ghcr.io/cirruslabs/macos-sequoia-vanilla:latest)
      --vm <name>           Base VM name (default: oa-clean-base)
      --force               Replace existing base VM
      --dry-run             Validate args and print planned Tart commands

  init-golden [options]
    Clone oa-clean-base -> oa-qa-golden, stage automated non-Homebrew/non-CLT
    installers for the 9 supported coding & AI apps + pre-seal verification
    script, and open the Tart GUI for one-time app setup & sign-in.
      --base <name>         Source base VM (default: oa-clean-base)
      --vm <name>           Golden VM name (default: oa-qa-golden)
      --apps <csv>          Comma-separated subset of supported apps:
                            antigravity,claude-desktop,chatgpt,vscode,cursor,
                            windsurf,claude-code,codex,opencode
                            (default: all 9 apps)
      --skip-apps           Do not stage automated app provisioning script
      --strict              Exit provisioning script on first vendor download failure
      --stage-dir <dir>     Directory to stage shared VM scripts (default: temp dir)
      --force               Replace existing golden VM
      --dry-run             Validate args, write staged scripts, print planned commands

  run [options]
    Clone oa-qa-golden -> oa-qa-run, stage the Desktop .dmg + staging launcher
    (OA_DESKTOP_ENV=staging) + read-only diagnostic collector into the Tart
    shared folder, optionally reset the staging QA workspace, and open Tart GUI.
      --dmg <path>          Local macOS .dmg installer to stage
      --fetch-latest        Download latest mac-arm64.dmg + .sha256 from
                            downloads.open-artifacts.com (verifying SHA-256)
      --staging-host <host> Optional staging host (<slug>.open-artifacts-staging.app)
      --reset-staging       Run scripts/qa/reset-staging-qa.sh before launching VM
      --golden <name>       Source golden VM (default: oa-qa-golden)
      --vm <name>           Run VM name (default: oa-qa-run)
      --stage-dir <dir>     Directory to stage shared VM files (default: temp dir)
      --force               Replace existing run VM if present
      --dry-run             Validate args, write staged scripts, print planned commands

  snapshot <name> [options]
    Clone oa-qa-run -> oa-repro-<name> to preserve a bug reproduction state.
      --from <vm>           Source VM (default: oa-qa-run)
      --force               Replace existing oa-repro-<name> VM
      --dry-run             Validate args and print planned Tart commands

  clean [options]
    Delete oa-qa-run (or --vm <name>).
      --vm <name>           VM to delete (default: oa-qa-run)
      --force               Allow deleting protected base/golden VMs
      --dry-run             Validate args and print planned Tart commands

Global options:
  -h, --help                Show this help text
EOF
}

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

log() {
  printf '[tart-qa] %s\n' "$*"
}

validate_vm_name() {
  local name="$1"
  local label="$2"
  if [[ ! "$name" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$ ]] || [[ "$name" == *".."* ]]; then
    die "Invalid ${label} '${name}': must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$ without '..'"
  fi
}

validate_staging_host() {
  local host="$1"
  if [[ ! "$host" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.open-artifacts-staging\.app$ ]]; then
    die "Refusing non-staging or invalid --staging-host '${host}': must end in .open-artifacts-staging.app"
  fi
  local slug="${host%"$STAGING_SUFFIX"}"
  if [[ ! "$slug" =~ ^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$ ]]; then
    die "Invalid staging workspace slug '${slug}' in '${host}'"
  fi
  if [[ ${#slug} -ge 4 && "${slug:2:2}" == "--" ]]; then
    die "Invalid staging workspace slug '${slug}': IDNA-reserved '--' at positions 3-4 is forbidden"
  fi
  if [[ "$slug" =~ $RESERVED_STAGING_SLUGS_REGEX ]]; then
    die "Refusing reserved staging platform host '${host}'"
  fi
}

validate_image_ref() {
  local ref="$1"
  if [[ ! "$ref" =~ ^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{1,255}$ ]] || [[ "$ref" == *".."* ]]; then
    die "Invalid OCI image reference '${ref}'"
  fi
}

is_known_app() {
  local needle="$1"
  local app
  for app in "${ALL_GOLDEN_APPS[@]}"; do
    if [[ "$app" == "$needle" ]]; then
      return 0
    fi
  done
  return 1
}

parse_apps_csv() {
  local csv="$1"
  SELECTED_APPS=()
  if [[ -z "$csv" ]]; then
    die "--apps requires a non-empty comma-separated list"
  fi
  local IFS=','
  local raw_items=()
  read -r -a raw_items <<<"$csv"
  local raw trimmed seen
  for raw in "${raw_items[@]}"; do
    trimmed="${raw#"${raw%%[![:space:]]*}"}"
    trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
    if [[ -z "$trimmed" ]]; then
      die "Empty app entry in --apps '${csv}'"
    fi
    if ! is_known_app "$trimmed"; then
      die "Unknown app '${trimmed}' in --apps. Allowed: ${ALL_GOLDEN_APPS[*]}"
    fi
    for seen in "${SELECTED_APPS[@]+"${SELECTED_APPS[@]}"}"; do
      if [[ "$seen" == "$trimmed" ]]; then
        die "Duplicate app '${trimmed}' in --apps"
      fi
    done
    SELECTED_APPS+=("$trimmed")
  done
}

require_tart_host() {
  if [[ "$(uname -s)" != "Darwin" ]]; then
    die "Tart VMs require macOS Apple Silicon (use --dry-run on Linux to validate commands and staged scripts)"
  fi
  if [[ "$(uname -m)" != "arm64" ]]; then
    die "Tart macOS VMs require Apple Silicon (arm64)"
  fi
  command -v tart >/dev/null 2>&1 || die "tart CLI not found; install with: brew install cirruslabs/cli/tart"
}

tart_vm_exists() {
  local vm="$1"
  tart list -q 2>/dev/null | grep -Fxq "$vm"
}

sha256_file() {
  local path="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$path" | awk '{print tolower($1)}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$path" | awk '{print tolower($1)}'
  else
    die "Neither shasum nor sha256sum is available to verify SHA-256"
  fi
}

fetch_latest_dmg() {
  local dest_dir="$1"
  command -v curl >/dev/null 2>&1 || die "curl is required for --fetch-latest"

  local json_tool=""
  if command -v node >/dev/null 2>&1; then
    json_tool="node"
  elif command -v python3 >/dev/null 2>&1; then
    json_tool="python3"
  else
    die "Either node or python3 is required for --fetch-latest"
  fi

  local meta_json=""
  local dmg_url=""
  local dmg_name=""
  local expected_sha=""

  log "Fetching latest Desktop release metadata from ${DESKTOP_RELEASE_JSON_URL}..."
  if meta_json="$(curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 30 "$DESKTOP_RELEASE_JSON_URL")"; then
    local parsed=""
    if [[ "$json_tool" == "node" ]]; then
      parsed="$(node -e '
        const d = JSON.parse(process.argv[1]);
        const arm = d?.installers?.["mac-arm64"];
        if (arm && typeof arm.url === "string" && typeof arm.filename === "string" && typeof arm.sha256 === "string") {
          process.stdout.write([arm.url, arm.filename, arm.sha256.toLowerCase()].join("\t"));
        }
      ' "$meta_json")"
    else
      parsed="$(python3 -c '
import json, sys
d = json.loads(sys.argv[1])
arm = (d.get("installers") or {}).get("mac-arm64") or {}
u, f, s = arm.get("url"), arm.get("filename"), arm.get("sha256")
if isinstance(u, str) and isinstance(f, str) and isinstance(s, str):
    sys.stdout.write(f"{u}\t{f}\t{s.lower()}")
' "$meta_json")"
    fi
    if [[ -n "$parsed" ]]; then
      IFS=$'\t' read -r dmg_url dmg_name expected_sha <<<"$parsed"
    fi
  fi

  if [[ -z "$dmg_url" ]]; then
    log "Falling back to GitHub Releases API (${GITHUB_RELEASES_API_URL})..."
    local gh_json=""
    gh_json="$(curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 30 \
      -H "Accept: application/vnd.github+json" "$GITHUB_RELEASES_API_URL")"
    local parsed=""
    if [[ "$json_tool" == "node" ]]; then
      parsed="$(node -e '
        const rels = JSON.parse(process.argv[1]);
        const tagRe = /^v\d+\.\d+\.\d+-desktop(?:\.\d+)?$/;
        for (const r of Array.isArray(rels) ? rels : []) {
          if (!r || r.draft || !tagRe.test(r.tag_name || "")) continue;
          const a = (r.assets || []).find((x) => x && typeof x.name === "string" && /^Open-Artifacts-\d+\.\d+\.\d+-mac-arm64\.dmg$/.test(x.name));
          if (a && typeof a.browser_download_url === "string") {
            process.stdout.write([a.browser_download_url, a.name, ""].join("\t"));
            break;
          }
        }
      ' "$gh_json")"
    else
      parsed="$(python3 -c '
import json, re, sys
rels = json.loads(sys.argv[1])
for r in (rels if isinstance(rels, list) else []):
    if not isinstance(r, dict) or r.get("draft") or not re.match(r"^v\d+\.\d+\.\d+-desktop(?:\.\d+)?$", r.get("tag_name") or ""):
        continue
    for a in r.get("assets") or []:
        name = a.get("name") or ""
        url = a.get("browser_download_url") or ""
        if re.match(r"^Open-Artifacts-\d+\.\d+\.\d+-mac-arm64\.dmg$", name) and url:
            sys.stdout.write(f"{url}\t{name}\t")
            sys.exit(0)
' "$gh_json")"
    fi
    IFS=$'\t' read -r dmg_url dmg_name expected_sha <<<"$parsed"
  fi

  [[ -n "$dmg_url" && -n "$dmg_name" ]] || die "Could not resolve latest mac-arm64.dmg release asset"
  if [[ ! "$dmg_name" =~ ^Open-Artifacts-[0-9]+\.[0-9]+\.[0-9]+-mac-arm64\.dmg$ ]]; then
    die "Refusing unexpected Desktop installer filename '${dmg_name}'"
  fi
  if [[ "$dmg_url" != https://downloads.open-artifacts.com/desktop/* && "$dmg_url" != https://github.com/open-artifacts-ai/open-artifacts/releases/download/* ]]; then
    die "Refusing untrusted Desktop download URL '${dmg_url}'"
  fi

  local sha_url="${dmg_url}.sha256"
  local sha_text=""
  log "Fetching SHA-256 checksum (${sha_url})..."
  sha_text="$(curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 30 "$sha_url")"
  local sha_from_file
  sha_from_file="$(printf '%s\n' "$sha_text" | awk 'NR==1 {print tolower($1)}')"
  if [[ ! "$sha_from_file" =~ ^[a-f0-9]{64}$ ]]; then
    die "Invalid SHA-256 digest in ${sha_url}"
  fi
  if [[ -n "$expected_sha" ]]; then
    if [[ ! "$expected_sha" =~ ^[a-f0-9]{64}$ ]] || [[ "$expected_sha" != "$sha_from_file" ]]; then
      die "SHA-256 mismatch between desktop-release.json (${expected_sha}) and .sha256 file (${sha_from_file})"
    fi
  else
    expected_sha="$sha_from_file"
  fi

  local dest_path="${dest_dir}/${dmg_name}"
  log "Downloading ${dmg_name}..."
  curl -fL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 600 -o "$dest_path" "$dmg_url"

  local actual_sha
  actual_sha="$(sha256_file "$dest_path")"
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    rm -f "$dest_path"
    die "SHA-256 verification FAILED for ${dmg_name}: expected ${expected_sha}, got ${actual_sha}"
  fi
  log "Verified SHA-256 for ${dmg_name}: ${actual_sha}"
  FETCHED_DMG_PATH="$dest_path"
}

write_golden_verify_script() {
  local dest="$1"
  cat <<'EOF' >"$dest"
#!/usr/bin/env bash
set -euo pipefail

# Pre-seal verification for oa-qa-golden.
# Asserts NO Xcode Command Line Tools, NO Homebrew, NO Open Artifacts Desktop,
# NO ~/.oa-bus, and NO Open Artifacts MCP entries exist before sealing.

FAILURES=0
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  FAILURES=$((FAILURES + 1))
}
pass() {
  printf 'OK:   %s\n' "$*"
}

# 1. Assert Xcode Command Line Tools remain absent (catches #6057 CLT stub regressions).
# Note: `xcode-select -p` prints an error and exits non-zero when CLT is absent
# without popping up the macOS CLT install dialog. Never invoke `xcode-select --install`
# or `/usr/bin/git`.
if xcode-select -p >/dev/null 2>&1; then
  fail "xcode-select -p succeeded; Xcode Command Line Tools must NOT be installed in oa-qa-golden"
else
  pass "xcode-select -p failed as expected (no CLT active)"
fi

if [[ -d "/Library/Developer/CommandLineTools" ]]; then
  fail "/Library/Developer/CommandLineTools exists; golden VM must stay CLT-free"
else
  pass "/Library/Developer/CommandLineTools absent"
fi

if [[ -e "/var/db/xcode_select_link" ]]; then
  fail "/var/db/xcode_select_link exists; golden VM must stay CLT-free"
else
  pass "/var/db/xcode_select_link absent"
fi

# 2. Assert Homebrew is absent.
for path in "/opt/homebrew" "/usr/local/Homebrew"; do
  if [[ -e "$path" ]]; then
    fail "Found ${path}; Homebrew must NOT be installed in oa-qa-golden"
  fi
done
pass "No Homebrew installation detected"

# 3. Assert Open Artifacts Desktop & ~/.oa-bus are absent.
for oa_path in \
  "/Applications/Open Artifacts.app" \
  "${HOME}/Applications/Open Artifacts.app" \
  "${HOME}/Library/Application Support/Open Artifacts" \
  "${HOME}/Library/Application Support/@oa/desktop" \
  "${HOME}/.oa-bus"; do
  if [[ -e "$oa_path" ]]; then
    fail "Found ${oa_path}; remove Open Artifacts state before sealing oa-qa-golden"
  fi
done
pass "No Open Artifacts Desktop app, app support, or ~/.oa-bus present"

# 4. Assert no Open Artifacts MCP entries exist in installed AI app configs.
MCP_CONFIGS=(
  "${HOME}/Library/Application Support/Claude/claude_desktop_config.json"
  "${HOME}/.gemini/antigravity/mcp_config.json"
  "${HOME}/.cursor/mcp.json"
  "${HOME}/.codeium/windsurf/mcp_config.json"
  "${HOME}/.claude.json"
  "${HOME}/.codex/config.toml"
  "${HOME}/.config/opencode/opencode.json"
  "${HOME}/Library/Application Support/Code/User/mcp.json"
)
for cfg in "${MCP_CONFIGS[@]}"; do
  if [[ -f "$cfg" ]] && grep -Eiq 'open-artifacts|oa-bus|mcp-proxy' "$cfg"; then
    fail "Found Open Artifacts MCP entry in ${cfg}; clean it before sealing oa-qa-golden"
  fi
done
pass "No Open Artifacts MCP entries found in connector configs"

if [[ "$FAILURES" -gt 0 ]]; then
  printf '\nPre-seal check FAILED (%d issue(s)). Fix them before shutting down oa-qa-golden.\n' "$FAILURES" >&2
  exit 1
fi

printf '\nAll pre-seal checks PASSED. You may now shut down the VM to seal oa-qa-golden.\n'
EOF
  chmod +x "$dest"
}

write_golden_provision_script() {
  local dest="$1"
  local strict_mode="$2"
  shift 2
  local apps=("$@")
  local apps_csv
  apps_csv="$(IFS=,; printf '%s' "${apps[*]}")"

  cat <<EOF >"$dest"
#!/usr/bin/env bash
set -euo pipefail

# Automated golden-VM app provisioning for oa-qa-golden (macOS Apple Silicon).
# Installs selected desktop AI apps, coding editors, and CLI harnesses using
# ONLY official HTTPS downloads, built-in macOS BSD tools (curl, hdiutil,
# ditto, unzip, tar, shasum), and standalone official Node.js arm64 tarballs.
#
# NEVER installs package managers that trigger Xcode Command Line Tools.
# Ends by asserting Xcode Command Line Tools remain absent.

STRICT_MODE=${strict_mode}
SELECTED_APPS_CSV="${apps_csv}"
EOF

  cat <<'EOF' >>"$dest"
LOCAL_BIN="${HOME}/.local/bin"
NODE_DIR="${HOME}/.local/node"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/oa-golden-provision.XXXXXX")"
trap 'rm -rf "$TMP_ROOT"' EXIT

mkdir -p "$LOCAL_BIN" "${HOME}/Applications"

INSTALLED=()
FALLBACKS=()

log() {
  printf '[golden-provision] %s\n' "$*"
}

record_ok() {
  INSTALLED+=("$1")
  log "Installed: $1"
}

record_fallback() {
  local app="$1"
  local page="$2"
  local reason="$3"
  FALLBACKS+=("${app}: ${page} (${reason})")
  printf '[MANUAL FALLBACK] %s: %s\n  Download manually from: %s\n' "$app" "$reason" "$page" >&2
  if [[ "$STRICT_MODE" -eq 1 ]]; then
    exit 1
  fi
}

ensure_path_in_zshrc() {
  local zshrc="${HOME}/.zshrc"
  local marker="# open-artifacts-qa-golden PATH"
  touch "$zshrc"
  if ! grep -Fq "$marker" "$zshrc"; then
    cat <<'ZEOF' >>"$zshrc"

# open-artifacts-qa-golden PATH
export PATH="${HOME}/.local/bin:${HOME}/.local/node/bin:${PATH}"
ZEOF
  fi
  export PATH="${LOCAL_BIN}:${NODE_DIR}/bin:${PATH}"
}

install_app_bundle() {
  local app_bundle="$1"
  local dest_dir="/Applications"
  if [[ ! -w "$dest_dir" ]]; then
    dest_dir="${HOME}/Applications"
  fi
  local base_name
  base_name="$(basename "$app_bundle")"
  rm -rf "${dest_dir:?}/${base_name}"
  ditto "$app_bundle" "${dest_dir}/${base_name}"
  xattr -dr com.apple.quarantine "${dest_dir}/${base_name}" 2>/dev/null || true
  log "Copied ${base_name} -> ${dest_dir}/${base_name}"
}

install_from_archive() {
  local app_id="$1"
  local url="$2"
  local fallback_page="$3"
  local work="${TMP_ROOT}/${app_id}"
  mkdir -p "$work"

  local artifact="${work}/download.bin"
  log "Downloading ${app_id} from ${url}..."
  if ! curl -fL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 600 -o "$artifact" "$url"; then
    record_fallback "$app_id" "$fallback_page" "download failed"
    return 0
  fi

  local file_desc
  file_desc="$(file -b "$artifact" 2>/dev/null || true)"
  if printf '%s' "$file_desc" | grep -qiE 'HTML|ASCII text|UTF-8 text'; then
    record_fallback "$app_id" "$fallback_page" "vendor returned HTML/text instead of a macOS archive"
    return 0
  fi

  if printf '%s' "$file_desc" | grep -qi 'Zip archive'; then
    local unpack="${work}/unzip"
    mkdir -p "$unpack"
    if ! unzip -q "$artifact" -d "$unpack"; then
      record_fallback "$app_id" "$fallback_page" "unzip failed"
      return 0
    fi
    local bundle
    bundle="$(find "$unpack" -maxdepth 3 -name '*.app' -type d | head -n 1 || true)"
    if [[ -z "$bundle" ]]; then
      record_fallback "$app_id" "$fallback_page" "no .app bundle found inside zip"
      return 0
    fi
    install_app_bundle "$bundle"
    record_ok "$app_id"
    return 0
  fi

  # Treat as DMG and mount read-only without GUI prompts.
  local dmg_path="${work}/${app_id}.dmg"
  mv "$artifact" "$dmg_path"
  local mount_point="${work}/mnt"
  mkdir -p "$mount_point"
  if ! hdiutil attach "$dmg_path" -nobrowse -readonly -mountpoint "$mount_point" >/dev/null; then
    record_fallback "$app_id" "$fallback_page" "hdiutil attach failed (unsupported format or vendor URL changed)"
    return 0
  fi
  local bundle=""
  bundle="$(find "$mount_point" -maxdepth 2 -name '*.app' -type d | head -n 1 || true)"
  if [[ -n "$bundle" ]]; then
    install_app_bundle "$bundle"
    hdiutil detach "$mount_point" -quiet || hdiutil detach "$mount_point" -force -quiet || true
    record_ok "$app_id"
  else
    hdiutil detach "$mount_point" -quiet || hdiutil detach "$mount_point" -force -quiet || true
    record_fallback "$app_id" "$fallback_page" "no .app bundle found inside DMG"
  fi
}

ensure_standalone_node() {
  if [[ -x "${NODE_DIR}/bin/node" && -x "${NODE_DIR}/bin/npm" ]]; then
    return 0
  fi
  log "Installing standalone official Node.js LTS (darwin-arm64 tarball, SHA-256 verified)..."
  local index_json="${TMP_ROOT}/node-index.json"
  curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 30 \
    -o "$index_json" "https://nodejs.org/dist/index.json"
  local node_ver
  node_ver="$(awk '
    /"version"/ { gsub(/[",]/, "", $2); v=$2 }
    /"lts"/ {
      if ($2 !~ /false/) { print v; exit }
    }
  ' "$index_json")"
  if [[ ! "$node_ver" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    log "Could not parse Node.js LTS version from index.json; falling back to v22.14.0"
    node_ver="v22.14.0"
  fi

  local tarball="node-${node_ver}-darwin-arm64.tar.gz"
  local base_url="https://nodejs.org/dist/${node_ver}"
  local shasums="${TMP_ROOT}/SHASUMS256.txt"
  local tar_path="${TMP_ROOT}/${tarball}"
  curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 30 -o "$shasums" "${base_url}/SHASUMS256.txt"
  curl -fL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 300 -o "$tar_path" "${base_url}/${tarball}"

  local expected_sha actual_sha
  expected_sha="$(awk -v f="$tarball" '$2 == f {print tolower($1)}' "$shasums")"
  actual_sha="$(shasum -a 256 "$tar_path" | awk '{print tolower($1)}')"
  if [[ -z "$expected_sha" || "$expected_sha" != "$actual_sha" ]]; then
    printf 'ERROR: Node.js SHA-256 mismatch (expected %s, got %s)\n' "$expected_sha" "$actual_sha" >&2
    return 1
  fi

  rm -rf "$NODE_DIR"
  mkdir -p "$NODE_DIR"
  tar -xzf "$tar_path" -C "$NODE_DIR" --strip-components=1
  ensure_path_in_zshrc
  log "Installed standalone Node.js ${node_ver} into ${NODE_DIR}"
}

install_windsurf() {
  local fallback="https://windsurf.com/download"
  local meta_url="${OA_QA_URL_WINDSURF:-https://windsurf-stable.codeium.com/api/update/darwin-arm64/stable/latest}"
  local meta_json="${TMP_ROOT}/windsurf-meta.json"
  if [[ -n "${OA_QA_URL_WINDSURF:-}" ]]; then
    install_from_archive "windsurf" "$meta_url" "$fallback"
    return 0
  fi
  if ! curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 30 -o "$meta_json" "$meta_url"; then
    record_fallback "windsurf" "$fallback" "failed to query Windsurf update endpoint"
    return 0
  fi
  local dl_url
  dl_url="$(sed -nE 's/.*"url"[[:space:]]*:[[:space:]]*"(https:\/\/[^"]+)".*/\1/p' "$meta_json" | head -n 1 || true)"
  if [[ -z "$dl_url" ]]; then
    record_fallback "windsurf" "$fallback" "no download URL in Windsurf update metadata"
    return 0
  fi
  install_from_archive "windsurf" "$dl_url" "$fallback"
}

install_claude_code() {
  local fallback="https://code.claude.com/docs/en/setup"
  local installer="${TMP_ROOT}/claude-install.sh"
  log "Installing Claude Code (native installer, no Node required)..."
  if curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 60 -o "$installer" "https://claude.ai/install.sh"; then
    if bash "$installer"; then
      record_ok "claude-code"
      return 0
    fi
  fi
  record_fallback "claude-code" "$fallback" "native installer failed"
}

install_codex() {
  local fallback="https://developers.openai.com/codex/cli/"
  log "Installing Codex CLI via standalone Node.js npm..."
  if ensure_standalone_node && "${NODE_DIR}/bin/npm" install -g @openai/codex; then
    if [[ -x "${NODE_DIR}/bin/codex" ]]; then
      ln -sf "${NODE_DIR}/bin/codex" "${LOCAL_BIN}/codex"
    fi
    record_ok "codex"
  else
    record_fallback "codex" "$fallback" "standalone npm install @openai/codex failed"
  fi
}

install_opencode() {
  local fallback="https://opencode.ai"
  local installer="${TMP_ROOT}/opencode-install.sh"
  log "Installing OpenCode CLI..."
  if curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 60 -o "$installer" "https://opencode.ai/install"; then
    if bash "$installer"; then
      record_ok "opencode"
      return 0
    fi
  fi
  if ensure_standalone_node && "${NODE_DIR}/bin/npm" install -g opencode-ai; then
    if [[ -x "${NODE_DIR}/bin/opencode" ]]; then
      ln -sf "${NODE_DIR}/bin/opencode" "${LOCAL_BIN}/opencode"
    fi
    record_ok "opencode"
  else
    record_fallback "opencode" "$fallback" "installer and standalone npm install failed"
  fi
}

ensure_path_in_zshrc

IFS=',' read -r -a APPS <<<"$SELECTED_APPS_CSV"
for app in "${APPS[@]}"; do
  case "$app" in
    antigravity)
      if [[ -n "${OA_QA_URL_ANTIGRAVITY:-}" ]]; then
        install_from_archive "antigravity" "$OA_QA_URL_ANTIGRAVITY" "https://antigravity.google/download"
      else
        install_from_archive "antigravity" "https://antigravity.google/download/mac-arm64" "https://antigravity.google/download"
      fi
      ;;
    claude-desktop)
      install_from_archive "claude-desktop" "${OA_QA_URL_CLAUDE_DESKTOP:-https://claude.ai/api/desktop/darwin/universal/dmg/latest/redirect}" "https://claude.com/download"
      ;;
    chatgpt)
      install_from_archive "chatgpt" "${OA_QA_URL_CHATGPT:-https://persistent.oaistatic.com/sidekick/public/ChatGPT_Desktop_public_latest.dmg}" "https://openai.com/chatgpt/download/"
      ;;
    vscode)
      install_from_archive "vscode" "${OA_QA_URL_VSCODE:-https://code.visualstudio.com/sha/download?build=stable&os=darwin-arm64}" "https://code.visualstudio.com/download"
      ;;
    cursor)
      install_from_archive "cursor" "${OA_QA_URL_CURSOR:-https://api2.cursor.sh/updates/download/golden/darwin-arm64/cursor/latest}" "https://cursor.com/download"
      ;;
    windsurf)
      install_windsurf
      ;;
    claude-code)
      install_claude_code
      ;;
    codex)
      install_codex
      ;;
    opencode)
      install_opencode
      ;;
    *)
      printf 'ERROR: Unsupported app %s\n' "$app" >&2
      exit 1
      ;;
  esac
done

# Post-install CLT-absent assertion before sign-in & sealing.
if xcode-select -p >/dev/null 2>&1 || [[ -d "/Library/Developer/CommandLineTools" ]]; then
  printf 'ERROR: Xcode Command Line Tools were unexpectedly installed during golden provisioning!\n' >&2
  exit 1
fi

printf '\n=== Golden Provisioning Summary ===\n'
printf 'Installed (%d): %s\n' "${#INSTALLED[@]}" "${INSTALLED[*]:-none}"
if [[ "${#FALLBACKS[@]}" -gt 0 ]]; then
  printf 'Manual fallback required (%d):\n' "${#FALLBACKS[@]}"
  for entry in "${FALLBACKS[@]}"; do
    printf '  - %s\n' "$entry"
  done
fi
printf 'CLT check: PASSED (xcode-select -p failed and /Library/Developer/CommandLineTools absent)\n'
printf 'Next: sign into each installed app, then run verify-golden-clean.sh before shutting down.\n'
EOF
  chmod +x "$dest"
}

write_staging_launchers() {
  local stage_dir="$1"
  local staging_host="${2:-}"

  local sh_path="${stage_dir}/launch-oa-staging.sh"
  local cmd_path="${stage_dir}/launch-oa-staging.command"

  cat <<EOF >"$sh_path"
#!/usr/bin/env bash
set -euo pipefail

# Launches Open Artifacts Desktop with strict staging signup targeting
# (https://signup.open-artifacts-staging.app and https://<slug>.open-artifacts-staging.app).
export OA_DESKTOP_ENV="staging"
STAGING_HINT_HOST="${staging_host}"

APP_BIN=""
for candidate in \
  "/Applications/Open Artifacts.app/Contents/MacOS/Open Artifacts" \
  "\${HOME}/Applications/Open Artifacts.app/Contents/MacOS/Open Artifacts"; do
  if [[ -x "\$candidate" ]]; then
    APP_BIN="\$candidate"
    break
  fi
done

if [[ -z "\$APP_BIN" ]]; then
  printf 'ERROR: Open Artifacts Desktop is not installed yet.\n' >&2
  printf 'Mount the staged .dmg in this shared folder and drag Open Artifacts.app into /Applications first.\n' >&2
  exit 1
fi

printf '[oa-staging] Launching Open Artifacts Desktop with OA_DESKTOP_ENV=%s\n' "\$OA_DESKTOP_ENV"
printf '[oa-staging] Signup origin: https://signup.open-artifacts-staging.app\n'
if [[ -n "\$STAGING_HINT_HOST" ]]; then
  printf '[oa-staging] Target QA host: https://%s\n' "\$STAGING_HINT_HOST"
fi

exec "\$APP_BIN" "\$@"
EOF
  chmod +x "$sh_path"

  cat <<'EOF' >"$cmd_path"
#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "${DIR}/launch-oa-staging.sh" "$@"
EOF
  chmod +x "$cmd_path"
}

write_diagnostic_collector() {
  local dest="$1"
  cat <<'EOF' >"$dest"
#!/usr/bin/env bash
set -euo pipefail

# Read-only diagnostic collector for Open Artifacts Desktop staging QA VMs.
# Captures macOS info, Desktop logs, ~/.oa-bus status/config (with secrets
# redacted), and CLT filesystem state WITHOUT invoking developer stub binaries.

OUT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="${1:-${OUT_DIR}/oa-diagnostics-${STAMP}.txt}"

redact_stream() {
  sed -E \
    -e 's/(oat_|oap_|oa_live_|oa_test_)[A-Za-z0-9._-]+/\1<REDACTED>/g' \
    -e 's/(Bearer[[:space:]]+)[A-Za-z0-9._~+\/=-]+/\1<REDACTED>/gi' \
    -e 's/(__Host-oa[-_][A-Za-z0-9_-]+=)[^;[:space:]]+/\1<REDACTED>/g' \
    -e 's/("(token|secret|password|authorization|cookie|apiKey|api_key|machine_token|sessionToken|access_token|refresh_token)"[[:space:]]*:[[:space:]]*")[^"]*"/\1<REDACTED>"/gi' \
    -e 's/((token|secret|password|authorization|cookie|api_key|machine_token)[[:space:]]*=[[:space:]]*)[^[:space:]"]+/\1<REDACTED>/gi'
}

section() {
  printf '\n==================== %s ====================\n' "$1"
}

{
  printf 'Open Artifacts Desktop QA Diagnostics (%s)\n' "$STAMP"

  section "macOS Environment"
  uname -a || true
  if command -v sw_vers >/dev/null 2>&1; then
    sw_vers || true
  fi

  section "Command Line Tools (filesystem-only check)"
  if [[ -d "/Library/Developer/CommandLineTools" ]]; then
    printf 'CommandLineTools directory: PRESENT\n'
  else
    printf 'CommandLineTools directory: ABSENT\n'
  fi
  if [[ -L "/var/db/xcode_select_link" || -e "/var/db/xcode_select_link" ]]; then
    printf 'xcode_select_link: PRESENT\n'
  else
    printf 'xcode_select_link: ABSENT\n'
  fi

  section "Open Artifacts Desktop App"
  for app_path in "/Applications/Open Artifacts.app" "${HOME}/Applications/Open Artifacts.app"; do
    if [[ -d "$app_path" ]]; then
      printf 'Installed: %s\n' "$app_path"
      plist="${app_path}/Contents/Info.plist"
      if [[ -f "$plist" ]] && command -v defaults >/dev/null 2>&1; then
        printf '  CFBundleShortVersionString: %s\n' "$(defaults read "$plist" CFBundleShortVersionString 2>/dev/null || printf 'unknown')"
        printf '  CFBundleVersion: %s\n' "$(defaults read "$plist" CFBundleVersion 2>/dev/null || printf 'unknown')"
      fi
    fi
  done

  section "Desktop Logs (redacted, last 200 lines per file)"
  for log_dir in \
    "${HOME}/Library/Logs/Open Artifacts" \
    "${HOME}/Library/Application Support/Open Artifacts/logs"; do
    if [[ -d "$log_dir" ]]; then
      printf 'Log dir: %s\n' "$log_dir"
      while IFS= read -r -d '' f; do
        printf '\n--- %s ---\n' "$f"
        tail -n 200 "$f" 2>/dev/null | redact_stream || true
      done < <(find "$log_dir" -maxdepth 2 -type f -print0 2>/dev/null)
    fi
  done

  section "oa-bus Directory & Config (redacted)"
  if [[ -d "${HOME}/.oa-bus" ]]; then
    ls -la "${HOME}/.oa-bus" 2>/dev/null || true
    while IFS= read -r -d '' f; do
      printf '\n--- %s ---\n' "$f"
      head -c 32768 "$f" 2>/dev/null | redact_stream || true
      printf '\n'
    done < <(find "${HOME}/.oa-bus" -maxdepth 3 -type f \( -name '*.json' -o -name '*.toml' -o -name '*.log' \) -print0 2>/dev/null)
  else
    printf '%s/.oa-bus: ABSENT\n' "${HOME}"
  fi

  section "Connector Config Presence (redacted)"
  for cfg in \
    "${HOME}/Library/Application Support/Claude/claude_desktop_config.json" \
    "${HOME}/.gemini/antigravity/mcp_config.json" \
    "${HOME}/.cursor/mcp.json" \
    "${HOME}/.codeium/windsurf/mcp_config.json" \
    "${HOME}/.claude.json" \
    "${HOME}/.codex/config.toml" \
    "${HOME}/.config/opencode/opencode.json" \
    "${HOME}/Library/Application Support/Code/User/mcp.json"; do
    if [[ -f "$cfg" ]]; then
      printf '\n--- %s (present) ---\n' "$cfg"
      head -c 16384 "$cfg" 2>/dev/null | redact_stream || true
      printf '\n'
    else
      printf '%s: absent\n' "$cfg"
    fi
  done
} >"$OUT_FILE"

printf 'Diagnostics written to: %s\n' "$OUT_FILE"
EOF
  chmod +x "$dest"
}

cmd_init_base() {
  local image="$DEFAULT_BASE_IMAGE"
  local vm="$DEFAULT_BASE_VM"
  local force=0
  local dry_run=0

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --image)
        [[ $# -ge 2 ]] || die "--image requires a value"
        image="$2"
        shift 2
        ;;
      --vm)
        [[ $# -ge 2 ]] || die "--vm requires a value"
        vm="$2"
        shift 2
        ;;
      --force)
        force=1
        shift
        ;;
      --dry-run)
        dry_run=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown option for init-base: $1"
        ;;
    esac
  done

  validate_image_ref "$image"
  validate_vm_name "$vm" "base VM name"

  if [[ "$dry_run" -eq 1 ]]; then
    log "[dry-run] init-base: image=${image} vm=${vm} force=${force}"
    if [[ "$force" -eq 1 ]]; then
      log "[dry-run] Would run: tart delete ${vm} (if present)"
    fi
    log "[dry-run] Would run: tart clone ${image} ${vm}"
    return 0
  fi

  require_tart_host
  if tart_vm_exists "$vm"; then
    if [[ "$force" -eq 1 ]]; then
      log "Removing existing VM '${vm}' (--force)..."
      tart delete "$vm"
    else
      die "VM '${vm}' already exists. Re-run with --force to replace it."
    fi
  fi

  log "Pulling clean vanilla macOS image '${image}' -> '${vm}'..."
  tart clone "$image" "$vm"
  log "Base VM '${vm}' ready (no Xcode Command Line Tools installed)."
}

cmd_init_golden() {
  local base_vm="$DEFAULT_BASE_VM"
  local golden_vm="$DEFAULT_GOLDEN_VM"
  local skip_apps=0
  local apps_explicit=0
  local strict_mode=0
  local stage_dir=""
  local force=0
  local dry_run=0
  SELECTED_APPS=("${ALL_GOLDEN_APPS[@]}")

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --base)
        [[ $# -ge 2 ]] || die "--base requires a value"
        base_vm="$2"
        shift 2
        ;;
      --vm)
        [[ $# -ge 2 ]] || die "--vm requires a value"
        golden_vm="$2"
        shift 2
        ;;
      --apps)
        [[ $# -ge 2 ]] || die "--apps requires a comma-separated list"
        apps_explicit=1
        parse_apps_csv "$2"
        shift 2
        ;;
      --skip-apps)
        skip_apps=1
        shift
        ;;
      --strict)
        strict_mode=1
        shift
        ;;
      --stage-dir)
        [[ $# -ge 2 ]] || die "--stage-dir requires a directory path"
        stage_dir="$2"
        shift 2
        ;;
      --force)
        force=1
        shift
        ;;
      --dry-run)
        dry_run=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown option for init-golden: $1"
        ;;
    esac
  done

  if [[ "$skip_apps" -eq 1 && "$apps_explicit" -eq 1 ]]; then
    die "--skip-apps and --apps cannot be combined"
  fi

  validate_vm_name "$base_vm" "base VM name"
  validate_vm_name "$golden_vm" "golden VM name"

  local created_temp=0
  if [[ -z "$stage_dir" ]]; then
    stage_dir="$(mktemp -d "${TMPDIR:-/tmp}/oa-qa-golden-stage.XXXXXX")"
    created_temp=1
  else
    mkdir -p "$stage_dir"
  fi

  write_golden_verify_script "${stage_dir}/verify-golden-clean.sh"
  if [[ "$skip_apps" -eq 0 ]]; then
    write_golden_provision_script "${stage_dir}/provision-golden-apps.sh" "$strict_mode" "${SELECTED_APPS[@]}"
  fi

  if [[ "$dry_run" -eq 1 ]]; then
    log "[dry-run] init-golden: base=${base_vm} vm=${golden_vm} skip_apps=${skip_apps} strict=${strict_mode} stage_dir=${stage_dir}"
    if [[ "$skip_apps" -eq 0 ]]; then
      log "[dry-run] Selected apps (${#SELECTED_APPS[@]}): ${SELECTED_APPS[*]}"
      log "[dry-run] Staged: ${stage_dir}/provision-golden-apps.sh"
    else
      log "[dry-run] Skipped automated app provisioning (--skip-apps)"
    fi
    log "[dry-run] Staged: ${stage_dir}/verify-golden-clean.sh"
    log "[dry-run] Would run: tart clone ${base_vm} ${golden_vm}"
    log "[dry-run] Would run: tart run ${golden_vm} --dir=oa-qa:${stage_dir}"
    if [[ "$created_temp" -eq 1 ]]; then
      rm -rf "$stage_dir"
    fi
    return 0
  fi

  require_tart_host
  if ! tart_vm_exists "$base_vm"; then
    die "Base VM '${base_vm}' not found. Run: scripts/qa/tart-desktop-staging.sh init-base"
  fi
  if tart_vm_exists "$golden_vm"; then
    if [[ "$force" -eq 1 ]]; then
      log "Removing existing VM '${golden_vm}' (--force)..."
      tart delete "$golden_vm"
    else
      die "Golden VM '${golden_vm}' already exists. Re-run with --force to replace it."
    fi
  fi

  log "Cloning '${base_vm}' -> '${golden_vm}'..."
  tart clone "$base_vm" "$golden_vm"

  cat <<EOF

=== Golden VM Setup Instructions (${golden_vm}) ===
Inside the macOS VM Terminal:
EOF
  if [[ "$skip_apps" -eq 0 ]]; then
    cat <<EOF
  1. Pre-install selected apps (${SELECTED_APPS[*]}) without Homebrew or CLT:
       bash "/Volumes/My Shared Files/oa-qa/provision-golden-apps.sh"
  2. Open and sign into your test accounts (Antigravity, Claude Desktop, ChatGPT Desktop, etc.).
  3. Verify the VM is clean and CLT-free before sealing:
       bash "/Volumes/My Shared Files/oa-qa/verify-golden-clean.sh"
  4. Shut down macOS inside the VM to seal '${golden_vm}'.
EOF
  else
    cat <<EOF
  1. Manually install & sign into your AI/editor apps (do NOT install Homebrew or Xcode CLT).
  2. Verify the VM is clean and CLT-free before sealing:
       bash "/Volumes/My Shared Files/oa-qa/verify-golden-clean.sh"
  3. Shut down macOS inside the VM to seal '${golden_vm}'.
EOF
  fi

  tart run "$golden_vm" --dir="oa-qa:${stage_dir}"
  if [[ "$created_temp" -eq 1 ]]; then
    rm -rf "$stage_dir"
  fi
}

cmd_run() {
  local dmg_path=""
  local fetch_latest=0
  local staging_host=""
  local reset_staging=0
  local golden_vm="$DEFAULT_GOLDEN_VM"
  local run_vm="$DEFAULT_RUN_VM"
  local stage_dir=""
  local force=0
  local dry_run=0

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dmg)
        [[ $# -ge 2 ]] || die "--dmg requires a file path"
        dmg_path="$2"
        shift 2
        ;;
      --fetch-latest)
        fetch_latest=1
        shift
        ;;
      --staging-host)
        [[ $# -ge 2 ]] || die "--staging-host requires a hostname"
        staging_host="$2"
        shift 2
        ;;
      --reset-staging)
        reset_staging=1
        shift
        ;;
      --golden)
        [[ $# -ge 2 ]] || die "--golden requires a VM name"
        golden_vm="$2"
        shift 2
        ;;
      --vm)
        [[ $# -ge 2 ]] || die "--vm requires a VM name"
        run_vm="$2"
        shift 2
        ;;
      --stage-dir)
        [[ $# -ge 2 ]] || die "--stage-dir requires a directory path"
        stage_dir="$2"
        shift 2
        ;;
      --force)
        force=1
        shift
        ;;
      --dry-run)
        dry_run=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown option for run: $1"
        ;;
    esac
  done

  if [[ -n "$dmg_path" && "$fetch_latest" -eq 1 ]]; then
    die "--dmg and --fetch-latest are mutually exclusive"
  fi
  if [[ -z "$dmg_path" && "$fetch_latest" -eq 0 ]]; then
    die "Specify either --dmg <path> or --fetch-latest"
  fi

  if [[ -n "$dmg_path" ]]; then
    [[ -f "$dmg_path" ]] || die "DMG file not found: ${dmg_path}"
    if [[ ! "$dmg_path" =~ \.[dD][mM][gG]$ ]]; then
      die "Installer must be a .dmg file: ${dmg_path}"
    fi
  fi

  if [[ -n "$staging_host" ]]; then
    validate_staging_host "$staging_host"
  fi
  validate_vm_name "$golden_vm" "golden VM name"
  validate_vm_name "$run_vm" "run VM name"

  local effective_reset_host="${staging_host:-$DEFAULT_QA_STAGING_HOST}"
  if [[ "$reset_staging" -eq 1 ]]; then
    validate_staging_host "$effective_reset_host"
    local reset_args=(--host "$effective_reset_host")
    if [[ "$dry_run" -eq 1 ]]; then
      reset_args+=(--dry-run)
    fi
    log "Invoking staging workspace reset for ${effective_reset_host}..."
    "${SCRIPT_DIR}/reset-staging-qa.sh" "${reset_args[@]}"
  fi

  local created_temp=0
  if [[ -z "$stage_dir" ]]; then
    stage_dir="$(mktemp -d "${TMPDIR:-/tmp}/oa-qa-run-stage.XXXXXX")"
    created_temp=1
  else
    mkdir -p "$stage_dir"
  fi

  write_staging_launchers "$stage_dir" "$staging_host"
  write_diagnostic_collector "${stage_dir}/collect-oa-diagnostics.sh"

  if [[ "$dry_run" -eq 1 ]]; then
    if [[ "$fetch_latest" -eq 1 ]]; then
      log "[dry-run] Would fetch latest mac-arm64.dmg + .sha256 from ${DESKTOP_RELEASE_JSON_URL} and verify SHA-256 into ${stage_dir}"
    else
      log "[dry-run] Would stage DMG '${dmg_path}' into ${stage_dir}/$(basename "$dmg_path")"
    fi
    log "[dry-run] Staged: ${stage_dir}/launch-oa-staging.sh"
    log "[dry-run] Staged: ${stage_dir}/launch-oa-staging.command"
    log "[dry-run] Staged: ${stage_dir}/collect-oa-diagnostics.sh"
    log "[dry-run] Would run: tart clone ${golden_vm} ${run_vm}"
    log "[dry-run] Would run: tart run ${run_vm} --dir=oa-qa:${stage_dir}"
    if [[ "$created_temp" -eq 1 ]]; then
      rm -rf "$stage_dir"
    fi
    return 0
  fi

  require_tart_host
  if ! tart_vm_exists "$golden_vm"; then
    die "Golden VM '${golden_vm}' not found. Run: scripts/qa/tart-desktop-staging.sh init-golden"
  fi
  if tart_vm_exists "$run_vm"; then
    if [[ "$force" -eq 1 ]]; then
      log "Removing previous run VM '${run_vm}' (--force)..."
      tart delete "$run_vm"
    else
      die "Run VM '${run_vm}' already exists. Run 'clean' or 'snapshot <name>' first, or pass --force."
    fi
  fi

  if [[ "$fetch_latest" -eq 1 ]]; then
    FETCHED_DMG_PATH=""
    fetch_latest_dmg "$stage_dir"
    log "Staged verified DMG: ${FETCHED_DMG_PATH}"
  else
    cp "$dmg_path" "${stage_dir}/$(basename "$dmg_path")"
    log "Staged local DMG: ${stage_dir}/$(basename "$dmg_path")"
  fi

  log "Cloning '${golden_vm}' -> '${run_vm}'..."
  tart clone "$golden_vm" "$run_vm"

  cat <<EOF

=== Staging QA Run (${run_vm}) ===
Inside the macOS VM:
  1. Open /Volumes/My Shared Files/oa-qa/ and mount the staged .dmg, dragging Open Artifacts.app into /Applications.
  2. Launch Desktop in staging mode by double-clicking launch-oa-staging.command
     (or run: bash "/Volumes/My Shared Files/oa-qa/launch-oa-staging.sh").
  3. Capture redacted diagnostics anytime with:
     bash "/Volumes/My Shared Files/oa-qa/collect-oa-diagnostics.sh"
EOF

  tart run "$run_vm" --dir="oa-qa:${stage_dir}"
  if [[ "$created_temp" -eq 1 ]]; then
    rm -rf "$stage_dir"
  fi
}

cmd_snapshot() {
  local snap_name=""
  local from_vm="$DEFAULT_RUN_VM"
  local force=0
  local dry_run=0

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --from)
        [[ $# -ge 2 ]] || die "--from requires a VM name"
        from_vm="$2"
        shift 2
        ;;
      --force)
        force=1
        shift
        ;;
      --dry-run)
        dry_run=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      -*)
        die "Unknown option for snapshot: $1"
        ;;
      *)
        if [[ -z "$snap_name" ]]; then
          snap_name="$1"
          shift
        else
          die "Unexpected argument for snapshot: $1"
        fi
        ;;
    esac
  done

  [[ -n "$snap_name" ]] || die "snapshot requires <name> (e.g. snapshot clt-repro-01)"
  validate_vm_name "$snap_name" "snapshot name"
  validate_vm_name "$from_vm" "source VM name"

  local target_vm="oa-repro-${snap_name}"
  validate_vm_name "$target_vm" "snapshot VM name"

  if [[ "$dry_run" -eq 1 ]]; then
    log "[dry-run] snapshot: from=${from_vm} target=${target_vm} force=${force}"
    log "[dry-run] Would run: tart clone ${from_vm} ${target_vm}"
    return 0
  fi

  require_tart_host
  if ! tart_vm_exists "$from_vm"; then
    die "Source VM '${from_vm}' does not exist"
  fi
  if tart_vm_exists "$target_vm"; then
    if [[ "$force" -eq 1 ]]; then
      tart delete "$target_vm"
    else
      die "Snapshot VM '${target_vm}' already exists. Pass --force to replace it."
    fi
  fi

  log "Cloning '${from_vm}' -> '${target_vm}'..."
  tart clone "$from_vm" "$target_vm"
  log "Saved reproduction snapshot '${target_vm}'."
}

cmd_clean() {
  local vm="$DEFAULT_RUN_VM"
  local force=0
  local dry_run=0

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --vm)
        [[ $# -ge 2 ]] || die "--vm requires a VM name"
        vm="$2"
        shift 2
        ;;
      --force)
        force=1
        shift
        ;;
      --dry-run)
        dry_run=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown option for clean: $1"
        ;;
    esac
  done

  validate_vm_name "$vm" "VM name"
  if [[ "$force" -eq 0 && ( "$vm" == "$DEFAULT_BASE_VM" || "$vm" == "$DEFAULT_GOLDEN_VM" ) ]]; then
    die "Refusing to delete protected VM '${vm}' without --force"
  fi

  if [[ "$dry_run" -eq 1 ]]; then
    log "[dry-run] clean: vm=${vm}"
    log "[dry-run] Would run: tart delete ${vm}"
    return 0
  fi

  require_tart_host
  if tart_vm_exists "$vm"; then
    log "Deleting VM '${vm}'..."
    tart delete "$vm"
    log "Deleted '${vm}'."
  else
    log "VM '${vm}' does not exist; nothing to clean."
  fi
}

if [[ $# -eq 0 ]]; then
  usage
  exit 0
fi

SUBCOMMAND="$1"
shift

case "$SUBCOMMAND" in
  -h|--help|help)
    usage
    exit 0
    ;;
  init-base)
    cmd_init_base "$@"
    ;;
  init-golden)
    cmd_init_golden "$@"
    ;;
  run)
    cmd_run "$@"
    ;;
  snapshot)
    cmd_snapshot "$@"
    ;;
  clean)
    cmd_clean "$@"
    ;;
  *)
    die "Unknown subcommand '${SUBCOMMAND}'. Run with --help for usage."
    ;;
esac
