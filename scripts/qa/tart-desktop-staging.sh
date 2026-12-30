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
readonly DESKTOP_RELEASE_JSON_URL="https://downloads.open-artifacts.com/desktop/desktop-release.json"
readonly GITHUB_RELEASES_PER_PAGE=100
readonly GITHUB_RELEASES_MAX_PAGES=5
readonly GITHUB_RELEASES_API_URL="https://api.github.com/repos/open-artifacts-ai/open-artifacts/releases?per_page=${GITHUB_RELEASES_PER_PAGE}"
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

# Ephemeral private temp directories and files cleaned up automatically on EXIT.
# Always register via `make_private_temp_dir var_name prefix` or
# `make_private_temp_file var_name prefix` in the current shell (NEVER in $()).
CLEANUP_DIRS=()
CLEANUP_FILES=()
cleanup_temp_paths() {
  local f d
  for f in "${CLEANUP_FILES[@]+"${CLEANUP_FILES[@]}"}"; do
    if [[ -n "$f" && ( -f "$f" || -L "$f" ) ]]; then
      rm -f "$f"
    fi
  done
  for d in "${CLEANUP_DIRS[@]+"${CLEANUP_DIRS[@]}"}"; do
    if [[ -n "$d" && -d "$d" ]]; then
      rm -rf "$d"
    fi
  done
}
trap cleanup_temp_paths EXIT

make_private_temp_dir() {
  local out_var="$1"
  local prefix="$2"
  local dir
  dir="$(mktemp -d "${TMPDIR:-/tmp}/${prefix}.XXXXXX")"
  chmod 700 "$dir"
  CLEANUP_DIRS+=("$dir")
  printf -v "$out_var" '%s' "$dir"
}

make_private_temp_file() {
  local out_var="$1"
  local prefix="$2"
  local file
  file="$(mktemp "${TMPDIR:-/tmp}/${prefix}.XXXXXX")"
  chmod 600 "$file"
  CLEANUP_FILES+=("$file")
  printf -v "$out_var" '%s' "$file"
}

usage() {
  cat <<'EOF'
Usage:
  scripts/qa/tart-desktop-staging.sh <subcommand> [options]

Repeatable macOS Apple Silicon Tart QA harness for testing Open Artifacts Desktop
against staging (OA_DESKTOP_ENV=staging) on a clean Mac with NO Xcode Command
Line Tools and NO Homebrew installed.

Subcommands:
  init-base [options]
    Pull a vanilla macOS Tart image into the base VM (default: oa-clean-base).
    Note: ghcr.io/cirruslabs/macos-sequoia-vanilla:latest pre-installs Xcode
    CLT during its Cirrus Packer build; init-golden reports CLT state and shows
    how to strip it before sealing oa-qa-golden.
      --image <ref>         OCI image (default: ghcr.io/cirruslabs/macos-sequoia-vanilla:latest)
      --vm <name>           Base VM name (default: oa-clean-base)
      --force               Replace existing base VM
      --dry-run             Validate args and print planned Tart commands (no disk writes)

  init-golden [options]
    Clone oa-clean-base -> <golden>-staging, stage automated non-Homebrew/non-CLT
    installers for the 9 supported coding & AI apps + pre-seal verification
    script, open Tart GUI for one-time setup & sign-in, and atomically promote
    <golden>-staging -> oa-qa-golden ONLY after pre-seal verification passes.
      --base <name>         Source base VM (default: oa-clean-base)
      --vm <name>           Golden VM name (default: oa-qa-golden)
      --apps <csv>          Comma-separated subset of supported apps:
                            antigravity,claude-desktop,chatgpt,vscode,cursor,
                            windsurf,claude-code,codex,opencode
                            (default: all 9 apps)
      --skip-apps           Do not stage automated app provisioning script
      --strict              Exit provisioning script on first vendor download failure
      --force               Replace existing golden/staging VMs
      --dry-run             Validate args and print planned commands (no disk writes)

  run [options]
    Complete all local preflight checks (Tart, golden VM, DMG + SHA-256),
    optionally reset the staging QA workspace, clone oa-qa-golden -> oa-qa-run,
    stage the verified Desktop .dmg + staging launcher (OA_DESKTOP_ENV=staging)
    + structural allowlist-only diagnostic collector into a private shared dir,
    open Tart GUI, and preserve any collected diagnostics on host exit.
      --dmg <path>          Local macOS .dmg installer to stage
      --fetch-latest        Download latest mac-arm64.dmg + .sha256 from
                            downloads.open-artifacts.com (validating redirects & SHA-256)
      --staging-host <host> Optional staging host (<slug>.open-artifacts-staging.app)
      --reset-staging       Run scripts/qa/reset-staging-qa.sh after local preflight succeeds
      --golden <name>       Source golden VM (default: oa-qa-golden)
      --vm <name>           Run VM name (default: oa-qa-run)
      --diagnostics-dir <d> Host directory to preserve VM diagnostic reports on exit
      --force               Replace existing run VM if present
      --dry-run             Validate args and print planned commands (no disk writes)

  snapshot <name> [options]
    Clone oa-qa-run -> oa-repro-<name> to preserve a bug reproduction state.
      --from <vm>           Source VM (default: oa-qa-run)
      --force               Replace existing oa-repro-<name> VM
      --dry-run             Validate args and print planned commands

  clean [options]
    Delete oa-qa-run (or --vm <name>). Protected base/golden VMs cannot be
    deleted via clean even with --force.
      --vm <name>           VM to delete (default: oa-qa-run)
      --dry-run             Validate args and print planned commands

  render-scripts <golden|run> --out-dir <dir> [options]
    Write the generated VM helper scripts into a fresh/empty non-symlink
    directory (chmod 700) for inspection or CI verification without launching Tart.
      --apps <csv>          (golden) App subset
      --skip-apps           (golden) Omit provision-golden-apps.sh
      --strict              (golden) Enable strict vendor failure mode
      --staging-host <host> (run) Optional staging host hint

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
  if [[ "$name" == *$'\n'* || "$name" == *$'\r'* ]]; then
    die "Invalid ${label}: multiline values are forbidden"
  fi
  if [[ ! "$name" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$ ]] || [[ "$name" == *".."* ]]; then
    die "Invalid ${label} '${name}': must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$ without '..'"
  fi
}

validate_staging_host() {
  local host="$1"
  if [[ -z "$host" || "$host" == *$'\n'* || "$host" == *$'\r'* ]]; then
    die "Refusing empty or multiline --staging-host"
  fi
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
  if [[ "$ref" == *$'\n'* || "$ref" == *$'\r'* ]]; then
    die "Invalid OCI image reference: multiline values are forbidden"
  fi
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
  if [[ "$csv" == *$'\n'* || "$csv" == *$'\r'* ]]; then
    die "--apps must be a single-line comma-separated list"
  fi
  if [[ ! "$csv" =~ ^[a-z0-9,\ -]+$ ]]; then
    die "--apps contains unsupported characters"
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

# Ensures a target directory is safe to populate (not a symlink, no pre-existing
# symlink/file collisions for the files we write, mode 700).
prepare_safe_output_dir() {
  local dir="$1"
  if [[ -L "$dir" ]]; then
    die "Refusing to write into symlink directory '${dir}'"
  fi
  if [[ -e "$dir" && ! -d "$dir" ]]; then
    die "Output path '${dir}' exists and is not a directory"
  fi
  if [[ ! -d "$dir" ]]; then
    mkdir -p "$dir"
    chmod 700 "$dir"
  fi
}

refuse_target_collision() {
  local path="$1"
  if [[ -L "$path" || -e "$path" ]]; then
    die "Refusing to overwrite pre-existing path or symlink '${path}'"
  fi
}

require_tart_host() {
  if [[ "$(uname -s)" != "Darwin" ]]; then
    die "Tart VMs require macOS Apple Silicon (use --dry-run on Linux to validate commands)"
  fi
  if [[ "$(uname -m)" != "arm64" ]]; then
    die "Tart macOS VMs require Apple Silicon (arm64)"
  fi
  command -v tart >/dev/null 2>&1 || die "tart CLI not found; install with: brew install cirruslabs/cli/tart"
}

tart_vm_exists() {
  local vm="$1"
  [[ -n "$vm" && "$vm" != *$'\n'* ]] || return 1
  local vms
  vms="$(tart list -q 2>/dev/null)" || return 1
  grep -Fxq -- "$vm" <<< "$vms"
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

# Validates an HTTPS URL for Desktop release downloads against strict host and
# path rules before every request and every redirect hop.
validate_release_url() {
  local url="$1"
  local allow_query="$2" # 0 | 1
  if [[ "$url" == *$'\n'* || "$url" == *$'\r'* || "$url" == *".."* ]]; then
    die "Refusing malformed release URL '${url}'"
  fi
  if [[ ! "$url" =~ ^https://([a-zA-Z0-9.-]+)/([^#]*)$ ]]; then
    die "Refusing non-HTTPS or fragment-bearing release URL '${url}'"
  fi
  local host="${BASH_REMATCH[1]}"
  local path="${BASH_REMATCH[2]}"
  if [[ "$host" == *"@"* || "$host" == *":"* ]]; then
    die "Refusing URL with credentials or explicit port: '${url}'"
  fi
  if [[ "$allow_query" -eq 0 && "$path" == *"?"* ]]; then
    die "Refusing query string on pinned release URL '${url}'"
  fi
  case "$host" in
    downloads.open-artifacts.com)
      if [[ "$path" == *"?"* ]]; then
        die "Refusing query string on R2 release URL '${url}'"
      fi
      if [[ ! "$path" =~ ^desktop/ ]]; then
        die "Refusing unexpected R2 path '${url}'"
      fi
      ;;
    api.github.com|github.com|objects.githubusercontent.com|release-assets.githubusercontent.com)
      ;;
    *)
      die "Refusing untrusted release host '${host}' in '${url}'"
      ;;
  esac
}

# Fetches an HTTPS URL following redirects manually so EVERY redirect hop is
# validated against `validate_release_url`. Uses `-q` to ignore ~/.curlrc and
# POSIX-portable awk (no GNU extensions) for Location header parsing.
fetch_allowlisted_release_file() {
  local url="$1"
  local out_file="$2"
  local allow_query="${3:-0}"
  local extra_accept="${4:-}"
  local out_headers_file="${5:-}"
  local max_hops=5
  local hop=0
  local current="$url"
  local hdr_file=""
  make_private_temp_file hdr_file "oa-qa-hdr"

  while (( hop <= max_hops )); do
    validate_release_url "$current" "$allow_query"
    local -a args=(
      -q
      --silent
      --show-error
      --proto "=https"
      --tlsv1.2
      --max-redirs 0
      --connect-timeout 15
      --max-time 600
      -D "$hdr_file"
      -o "$out_file"
      -w '%{http_code}'
    )
    if [[ -n "$extra_accept" ]]; then
      args+=(-H "Accept: ${extra_accept}")
    fi

    local status
    if ! status="$(curl "${args[@]}" "$current")"; then
      rm -f "$hdr_file"
      return 1
    fi

    case "$status" in
      200)
        if [[ -n "$out_headers_file" ]]; then
          cp "$hdr_file" "$out_headers_file"
        fi
        rm -f "$hdr_file"
        return 0
        ;;
      301|302|303|307|308)
        local loc
        loc="$(awk 'tolower($0) ~ /^location:[[:space:]]*/ { sub(/^[^:]+:[[:space:]]*/, ""); sub(/\r$/, ""); val = $0; found = 1 } END { if (found) print val }' "$hdr_file")"
        if [[ -z "$loc" ]]; then
          rm -f "$hdr_file"
          die "Redirect (${status}) from '${current}' lacked a Location header"
        fi
        current="$loc"
        # GitHub release asset redirects to objects/release-assets use signed query params.
        allow_query=1
        hop=$((hop + 1))
        ;;
      *)
        rm -f "$hdr_file"
        return 1
        ;;
    esac
  done

  rm -f "$hdr_file"
  die "Too many redirects fetching '${url}'"
}

validate_github_releases_page_url() {
  local url="$1"
  validate_release_url "$url" 1
  if [[ ! "$url" =~ ^https://api\.github\.com/(repos/open-artifacts-ai/open-artifacts|repositories/[0-9]+)/releases(\?[A-Za-z0-9._=&%-]+)?$ ]]; then
    die "Refusing untrusted GitHub Releases pagination URL '${url}'"
  fi
}

has_http_link_header() {
  local hdr_file="$1"
  awk 'BEGIN { found = 0 } tolower($0) ~ /^link:[[:space:]]*/ { found = 1 } END { exit(found ? 0 : 1) }' "$hdr_file"
}

# Extracts the URL for rel="next" from an HTTP response headers file
# (POSIX-portable awk: handles HTTP/2 lowercase `link:`, CRLF, and multi-link headers).
extract_next_link_url() {
  local hdr_file="$1"
  awk '
    tolower($0) ~ /^link:[[:space:]]*/ {
      line = $0
      sub(/^[^:]+:[[:space:]]*/, "", line)
      sub(/\r$/, "", line)
      n = split(line, parts, ",")
      for (i = 1; i <= n; i++) {
        part = parts[i]
        if (tolower(part) ~ /;[[:space:]]*rel="next"([[:space:]]*;|[[:space:]]*$)/ || tolower(part) ~ /;[[:space:]]*rel=next([[:space:]]*;|[[:space:]]*$)/) {
          if (match(part, /<[^>]+>/)) {
            url = substr(part, RSTART + 1, RLENGTH - 2)
            found = 1
          }
        }
      }
    }
    END {
      if (found) print url
    }
  ' "$hdr_file"
}

resolve_json_tool() {
  if [[ -n "${OA_QA_JSON_TOOL:-}" ]]; then
    case "$OA_QA_JSON_TOOL" in
      node|python3)
        command -v "$OA_QA_JSON_TOOL" >/dev/null 2>&1 || die "Requested OA_QA_JSON_TOOL='${OA_QA_JSON_TOOL}' not found in PATH"
        printf '%s' "$OA_QA_JSON_TOOL"
        return 0
        ;;
      *)
        die "Invalid OA_QA_JSON_TOOL '${OA_QA_JSON_TOOL}': must be 'node' or 'python3'"
        ;;
    esac
  fi
  if command -v node >/dev/null 2>&1; then
    printf 'node'
  elif command -v python3 >/dev/null 2>&1; then
    printf 'python3'
  else
    die "Either node or python3 is required for --fetch-latest"
  fi
}

# Parses one page of GitHub Releases API JSON for the newest non-draft `-desktop`
# release containing BOTH `Open-Artifacts-<ver>-mac-arm64.dmg` AND `<dmg>.sha256`.
# Emits `FOUND\t<dmg_url>\t<dmg_name>\t<sha_url>` or `NONE\t<page_item_count>`.
parse_github_releases_page() {
  local json_tool="$1"
  local gh_file="$2"
  if [[ "$json_tool" == "node" ]]; then
    node -e '
      const fs = require("node:fs");
      const rels = JSON.parse(fs.readFileSync(0, "utf8"));
      if (!Array.isArray(rels)) process.exit(2);
      const tagRe = /^v\d+\.\d+\.\d+-desktop(?:\.\d+)?$/;
      const dmgRe = /^Open-Artifacts-\d+\.\d+\.\d+-mac-arm64\.dmg$/;
      for (const r of rels) {
        if (!r || typeof r !== "object" || r.draft || !tagRe.test(r.tag_name || "")) continue;
        const assets = Array.isArray(r.assets) ? r.assets : [];
        const dmg = assets.find(
          (x) => x && typeof x.name === "string" && dmgRe.test(x.name) && typeof x.browser_download_url === "string" && x.browser_download_url.length > 0
        );
        if (!dmg) continue;
        const sha = assets.find(
          (x) => x && x.name === dmg.name + ".sha256" && typeof x.browser_download_url === "string" && x.browser_download_url.length > 0
        );
        if (!sha) continue;
        process.stdout.write(["FOUND", dmg.browser_download_url, dmg.name, sha.browser_download_url].join("\t"));
        process.exit(0);
      }
      process.stdout.write(["NONE", String(rels.length)].join("\t"));
    ' < "$gh_file"
  else
    python3 -c '
import json, re, sys
rels = json.loads(sys.stdin.read())
if not isinstance(rels, list):
    sys.exit(2)
tag_re = re.compile(r"^v\d+\.\d+\.\d+-desktop(?:\.\d+)?$")
dmg_re = re.compile(r"^Open-Artifacts-\d+\.\d+\.\d+-mac-arm64\.dmg$")
for r in rels:
    if not isinstance(r, dict) or r.get("draft") or not tag_re.match(r.get("tag_name") or ""):
        continue
    assets = r.get("assets")
    if not isinstance(assets, list):
        continue
    dmg = None
    for a in assets:
        if not isinstance(a, dict):
            continue
        name = a.get("name")
        url = a.get("browser_download_url")
        if isinstance(name, str) and dmg_re.match(name) and isinstance(url, str) and url:
            dmg = (name, url)
            break
    if not dmg:
        continue
    sha_name = dmg[0] + ".sha256"
    sha_url = None
    for a in assets:
        if not isinstance(a, dict):
            continue
        if a.get("name") == sha_name and isinstance(a.get("browser_download_url"), str) and a.get("browser_download_url"):
            sha_url = a.get("browser_download_url")
            break
    if not sha_url:
        continue
    sys.stdout.write("\t".join(["FOUND", dmg[1], dmg[0], sha_url]))
    sys.exit(0)
sys.stdout.write("\t".join(["NONE", str(len(rels))]))
' < "$gh_file"
  fi
}

# Downloads into a private staging temp dir, verifies SHA-256 completely, and
# only moves the verified .dmg into `dest_dir` on success.
fetch_latest_dmg() {
  local dest_dir="$1"
  command -v curl >/dev/null 2>&1 || die "curl is required for --fetch-latest"

  local json_tool
  json_tool="$(resolve_json_tool)"

  local dl_work=""
  make_private_temp_dir dl_work "oa-qa-dl"
  local meta_file="${dl_work}/meta.json"
  local dmg_url=""
  local dmg_name=""
  local expected_sha=""
  local gh_sha_url=""
  local pages_checked=0

  log "Fetching latest Desktop release metadata from ${DESKTOP_RELEASE_JSON_URL}..."
  if fetch_allowlisted_release_file "$DESKTOP_RELEASE_JSON_URL" "$meta_file" 0; then
    local parsed=""
    if [[ "$json_tool" == "node" ]]; then
      parsed="$(node -e '
        const fs = require("node:fs");
        const d = JSON.parse(fs.readFileSync(0, "utf8"));
        const arm = d && d.installers && d.installers["mac-arm64"];
        if (arm && typeof arm.url === "string" && typeof arm.filename === "string" && typeof arm.sha256 === "string") {
          process.stdout.write([arm.url, arm.filename, arm.sha256.toLowerCase()].join("\t"));
        }
      ' < "$meta_file")"
    else
      parsed="$(python3 -c '
import json, sys
d = json.loads(sys.stdin.read())
arm = (d.get("installers") or {}).get("mac-arm64") or {}
u, f, s = arm.get("url"), arm.get("filename"), arm.get("sha256")
if isinstance(u, str) and isinstance(f, str) and isinstance(s, str):
    sys.stdout.write("\t".join([u, f, s.lower()]))
' < "$meta_file")"
    fi
    if [[ -n "$parsed" ]]; then
      IFS=$'\t' read -r dmg_url dmg_name expected_sha <<<"$parsed"
    fi
  fi

  if [[ -z "$dmg_url" ]]; then
    log "Falling back to GitHub Releases API (${GITHUB_RELEASES_API_URL}, up to ${GITHUB_RELEASES_MAX_PAGES} pages)..."
    local page=1
    local page_url="$GITHUB_RELEASES_API_URL"
    while (( page <= GITHUB_RELEASES_MAX_PAGES )); do
      local gh_file="${dl_work}/gh-releases-p${page}.json"
      local gh_hdr="${dl_work}/gh-releases-p${page}.hdr"
      validate_github_releases_page_url "$page_url"
      log "Scanning GitHub Releases page ${page}/${GITHUB_RELEASES_MAX_PAGES}..."
      fetch_allowlisted_release_file "$page_url" "$gh_file" 1 "application/vnd.github+json" "$gh_hdr" \
        || die "Failed fetching Desktop releases from R2 and GitHub API (page ${page})"
      pages_checked="$page"

      local parsed=""
      if ! parsed="$(parse_github_releases_page "$json_tool" "$gh_file")"; then
        die "Invalid GitHub Releases API JSON response on page ${page}"
      fi

      local status_tag="" f1="" f2="" f3=""
      IFS=$'\t' read -r status_tag f1 f2 f3 <<<"$parsed"
      if [[ "$status_tag" == "FOUND" ]]; then
        dmg_url="$f1"
        dmg_name="$f2"
        gh_sha_url="$f3"
        break
      fi

      if (( page >= GITHUB_RELEASES_MAX_PAGES )); then
        break
      fi

      local has_link=0
      if has_http_link_header "$gh_hdr"; then
        has_link=1
      fi

      local next_url=""
      next_url="$(extract_next_link_url "$gh_hdr")"
      if [[ -n "$next_url" ]]; then
        validate_github_releases_page_url "$next_url"
        page_url="$next_url"
        page=$((page + 1))
      elif [[ "$has_link" -eq 1 ]]; then
        # Link header present without rel="next" means we reached the last page.
        break
      elif [[ "$f1" =~ ^[0-9]+$ ]] && (( f1 >= GITHUB_RELEASES_PER_PAGE )); then
        # No Link header (e.g. stripped by proxy) on a full page -> request next ?page=N.
        page=$((page + 1))
        page_url="${GITHUB_RELEASES_API_URL}&page=${page}"
      else
        break
      fi
    done
  fi

  if [[ -z "$dmg_url" || -z "$dmg_name" ]]; then
    if (( pages_checked > 0 )); then
      die "Could not resolve latest mac-arm64.dmg + .sha256 Desktop release asset after checking R2 and ${pages_checked} GitHub Releases page(s) (max ${GITHUB_RELEASES_MAX_PAGES})"
    fi
    die "Could not resolve latest mac-arm64.dmg release asset"
  fi
  if [[ ! "$dmg_name" =~ ^Open-Artifacts-[0-9]+\.[0-9]+\.[0-9]+-mac-arm64\.dmg$ ]]; then
    die "Refusing unexpected Desktop installer filename '${dmg_name}'"
  fi
  if [[ "$dmg_url" != https://downloads.open-artifacts.com/desktop/* && "$dmg_url" != https://github.com/open-artifacts-ai/open-artifacts/releases/download/* ]]; then
    die "Refusing untrusted Desktop download URL '${dmg_url}'"
  fi
  validate_release_url "$dmg_url" 0

  local sha_url="${dmg_url}.sha256"
  if [[ -n "$gh_sha_url" && "$gh_sha_url" != "$sha_url" ]]; then
    die "Refusing mismatched SHA-256 asset URL '${gh_sha_url}' (expected '${sha_url}')"
  fi
  local sha_file="${dl_work}/${dmg_name}.sha256"
  log "Fetching SHA-256 checksum (${sha_url})..."
  fetch_allowlisted_release_file "$sha_url" "$sha_file" 0 \
    || die "Failed fetching SHA-256 checksum from ${sha_url}"
  local sha_from_file
  sha_from_file="$(awk 'NR==1 {print tolower($1)}' "$sha_file")"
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

  local tmp_dmg="${dl_work}/${dmg_name}"
  log "Downloading ${dmg_name} to private staging area..."
  fetch_allowlisted_release_file "$dmg_url" "$tmp_dmg" 0 \
    || die "Failed downloading ${dmg_name}"

  local actual_sha
  actual_sha="$(sha256_file "$tmp_dmg")"
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    rm -f "$tmp_dmg"
    die "SHA-256 verification FAILED for ${dmg_name}: expected ${expected_sha}, got ${actual_sha}"
  fi

  local final_path="${dest_dir}/${dmg_name}"
  refuse_target_collision "$final_path"
  mv "$tmp_dmg" "$final_path"
  log "Verified SHA-256 for ${dmg_name}: ${actual_sha}"
  FETCHED_DMG_PATH="$final_path"
}

write_golden_verify_script() {
  local dest="$1"
  refuse_target_collision "$dest"
  cat <<'EOF' >"$dest"
#!/usr/bin/env bash
set -euo pipefail

# Pre-seal verification for oa-qa-golden.
# Asserts NO Xcode Command Line Tools, NO Homebrew, NO Open Artifacts Desktop,
# NO ~/.oa-bus, and NO Open Artifacts MCP entries exist before sealing.
# On full PASS, writes golden-verified.ok in this shared folder so the host
# runner can atomically promote <golden>-staging -> oa-qa-golden.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MARKER_FILE="${SCRIPT_DIR}/golden-verified.ok"
rm -f "$MARKER_FILE"

CLT_DIR="${OA_QA_CLT_DIR:-/Library/Developer/CommandLineTools}"
XCODE_SELECT_LINK="${OA_QA_XCODE_SELECT_LINK:-/var/db/xcode_select_link}"

FAILURES=0
CLT_FAILURES=0
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  FAILURES=$((FAILURES + 1))
}
pass() {
  printf 'OK:   %s\n' "$*"
}

describe_clt_dir() {
  local dir="$1"
  if [[ -L "$dir" ]]; then
    printf 'symlink'
  elif [[ -d "$dir" ]]; then
    local clt_bin_dir="${dir}/usr/bin"
    if [[ -x "${clt_bin_dir}/git" || -e "${clt_bin_dir}/git" ]]; then
      printf 'full-clt (clt git binary present)'
    else
      local entry_count
      entry_count="$(find "$dir" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l | tr -d ' ')"
      if [[ "$entry_count" == "0" ]]; then
        printf 'empty-stub (0 entries, no clt git binary)'
      else
        printf 'populated (%s entries, no clt git binary)' "$entry_count"
      fi
    fi
  elif [[ -e "$dir" ]]; then
    printf 'non-directory'
  else
    printf 'absent'
  fi
}

# 1. Assert Xcode Command Line Tools remain absent (catches #6057 CLT stub regressions).
# `xcode-select -p` prints an error and exits non-zero when CLT is absent without
# triggering the macOS install dialog. Never run `xcode-select --install` or `/usr/bin/git`.
xcode_select_path=""
if xcode_select_path="$(xcode-select -p 2>/dev/null)"; then
  fail "xcode-select -p succeeded ('${xcode_select_path}'); Xcode Command Line Tools must NOT be installed in oa-qa-golden"
  CLT_FAILURES=$((CLT_FAILURES + 1))
else
  pass "xcode-select -p failed as expected (no CLT active)"
fi

clt_dir_state="$(describe_clt_dir "$CLT_DIR")"
if [[ "$clt_dir_state" != "absent" ]]; then
  fail "${CLT_DIR} exists [${clt_dir_state}]; golden VM must stay strictly CLT-free for #6057 testing"
  CLT_FAILURES=$((CLT_FAILURES + 1))
else
  pass "${CLT_DIR} absent"
fi

if [[ -L "$XCODE_SELECT_LINK" || -e "$XCODE_SELECT_LINK" ]]; then
  fail "${XCODE_SELECT_LINK} exists; golden VM must stay CLT-free"
  CLT_FAILURES=$((CLT_FAILURES + 1))
else
  pass "${XCODE_SELECT_LINK} absent"
fi

if [[ "$CLT_FAILURES" -gt 0 ]]; then
  cat <<'CLT_NOTE_EOF' >&2
NOTE: ghcr.io/cirruslabs/macos-sequoia-vanilla:latest pre-installs Xcode Command
Line Tools during its Cirrus Packer build (for Ansible system-updater).
To make oa-qa-golden genuinely CLT-free for #6057 testing, run inside this VM:
  sudo rm -rf /Library/Developer/CommandLineTools /var/db/xcode_select_link && sudo xcode-select --reset
Then re-run verify-golden-clean.sh.
CLT_NOTE_EOF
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

# 4. Assert no Open Artifacts MCP entries exist in installed AI app configs
# (including both current Antigravity path ~/.gemini/config/mcp_config.json and legacy path).
MCP_CONFIGS=(
  "${HOME}/Library/Application Support/Claude/claude_desktop_config.json"
  "${HOME}/.gemini/config/mcp_config.json"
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
  printf '\nPre-seal check FAILED (%d issue(s)). Fix them before shutting down.\n' "$FAILURES" >&2
  exit 1
fi

printf 'PASSED %s\n' "$(date -u +%Y%m%dT%H%M%SZ)" >"$MARKER_FILE"
printf '\nAll pre-seal checks PASSED (wrote %s).\nShut down macOS now to promote oa-qa-golden.\n' "$MARKER_FILE"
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

  refuse_target_collision "$dest"
  cat <<EOF >"$dest"
#!/usr/bin/env bash
set -euo pipefail

# Automated golden-VM app provisioning for oa-qa-golden (macOS Apple Silicon).
# Installs selected desktop AI apps, coding editors, and CLI harnesses using
# ONLY official HTTPS downloads from allowlisted vendor hosts, built-in macOS
# BSD tools (curl, hdiutil, ditto, unzip, tar, shasum, codesign), and a
# SHA-256-verified standalone official Node.js arm64 LTS tarball.
#
# No remote shell-pipe installers, no package managers that trigger Xcode CLT.
# Ends by asserting Xcode Command Line Tools remain absent.

STRICT_MODE=${strict_mode}
SELECTED_APPS_CSV="${apps_csv}"
EOF

  cat <<'EOF' >>"$dest"
LOCAL_BIN="${HOME}/.local/bin"
NODE_DIR="${HOME}/.local/node"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/oa-golden-provision.XXXXXX")"
chmod 700 "$TMP_ROOT"

ACTIVE_MOUNTS=()
ACTIVE_STAGED_APPS=()
ACTIVE_SWAP_DEST=""
ACTIVE_SWAP_BACKUP=""
CLEANUP_RAN=0
cleanup_provision() {
  if [[ "$CLEANUP_RAN" -eq 1 ]]; then
    return 0
  fi
  CLEANUP_RAN=1
  if [[ -n "${ACTIVE_SWAP_BACKUP:-}" && -e "$ACTIVE_SWAP_BACKUP" && -n "${ACTIVE_SWAP_DEST:-}" && ! -e "$ACTIVE_SWAP_DEST" ]]; then
    if ! mv "$ACTIVE_SWAP_BACKUP" "$ACTIVE_SWAP_DEST" 2>/dev/null; then
      printf 'WARNING: Failed to restore %s from surviving backup %s\n' "$ACTIVE_SWAP_DEST" "$ACTIVE_SWAP_BACKUP" >&2
    fi
  fi
  ACTIVE_SWAP_DEST=""
  ACTIVE_SWAP_BACKUP=""
  local m s
  for s in "${ACTIVE_STAGED_APPS[@]+"${ACTIVE_STAGED_APPS[@]}"}"; do
    if [[ -n "$s" && ! -L "$s" && -d "$s" ]]; then
      rm -rf "$s"
    fi
  done
  for m in "${ACTIVE_MOUNTS[@]+"${ACTIVE_MOUNTS[@]}"}"; do
    if [[ -n "$m" && -d "$m" ]]; then
      hdiutil detach "$m" -quiet 2>/dev/null || hdiutil detach "$m" -force -quiet 2>/dev/null || true
    fi
  done
  rm -rf "$TMP_ROOT"
}
on_signal_provision() {
  local sig="$1"
  cleanup_provision
  trap - "$sig" EXIT
  kill -s "$sig" "$$" 2>/dev/null || exit 143
}
trap cleanup_provision EXIT
trap 'on_signal_provision INT' INT
trap 'on_signal_provision TERM' TERM

mkdir -p "$LOCAL_BIN" "${HOME}/Applications"

INSTALLED=()
FALLBACKS=()
CLT_DIR="${OA_QA_CLT_DIR:-/Library/Developer/CommandLineTools}"
XCODE_SELECT_LINK="${OA_QA_XCODE_SELECT_LINK:-/var/db/xcode_select_link}"
CLT_BASELINE_STATE=""
CLT_LAST_STATE=""
CLT_INTRODUCED_BY=""
CLT_CHANGED_STEPS=()

log() {
  printf '[golden-provision] %s\n' "$*"
}

describe_clt_dir() {
  local dir="$1"
  if [[ -L "$dir" ]]; then
    printf 'symlink'
  elif [[ -d "$dir" ]]; then
    local clt_bin_dir="${dir}/usr/bin"
    if [[ -x "${clt_bin_dir}/git" || -e "${clt_bin_dir}/git" ]]; then
      printf 'full-clt(clt-git)'
    else
      local entry_count
      entry_count="$(find "$dir" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l | tr -d ' ')"
      if [[ "$entry_count" == "0" ]]; then
        printf 'empty-stub(0)'
      else
        printf 'populated(%s)' "$entry_count"
      fi
    fi
  elif [[ -e "$dir" ]]; then
    printf 'non-directory'
  else
    printf 'absent'
  fi
}

# Read-only CLT state snapshot (never triggers CLT installation or git).
clt_state_snapshot() {
  local xs_state="absent"
  local xs_path=""
  if xs_path="$(xcode-select -p 2>/dev/null)"; then
    xs_state="active:${xs_path}"
  fi

  local dir_state
  dir_state="$(describe_clt_dir "$CLT_DIR")"

  local link_state="absent"
  if [[ -L "$XCODE_SELECT_LINK" || -e "$XCODE_SELECT_LINK" ]]; then
    link_state="present"
  fi

  if [[ "$xs_state" == "absent" && "$dir_state" == "absent" && "$link_state" == "absent" ]]; then
    printf 'ABSENT'
  else
    printf 'PRESENT(xcode-select=%s, clt_dir=%s, xcode_select_link=%s)' "$xs_state" "$dir_state" "$link_state"
  fi
}

record_clt_baseline() {
  CLT_BASELINE_STATE="$(clt_state_snapshot)"
  CLT_LAST_STATE="$CLT_BASELINE_STATE"
  if [[ "$CLT_BASELINE_STATE" == "ABSENT" ]]; then
    log "CLT check [baseline]: ABSENT (clean base VM)"
  else
    log "CLT check [baseline]: ${CLT_BASELINE_STATE}"
    printf 'WARNING: Xcode Command Line Tools are ALREADY present in the base VM before provisioning (%s).\n' "$CLT_BASELINE_STATE" >&2
    printf '  Note: ghcr.io/cirruslabs/macos-sequoia-vanilla:latest pre-installs CLT during its Cirrus Packer build.\n' >&2
    printf '  To make this VM genuinely CLT-free for #6057 testing before sealing, run inside the VM:\n' >&2
    printf '    sudo rm -rf /Library/Developer/CommandLineTools /var/db/xcode_select_link && sudo xcode-select --reset\n' >&2
  fi
}

check_clt_after_step() {
  local step_name="$1"
  local current_state
  current_state="$(clt_state_snapshot)"
  if [[ -z "$CLT_LAST_STATE" ]]; then
    CLT_BASELINE_STATE="$current_state"
    CLT_LAST_STATE="$current_state"
    log "CLT check [after ${step_name}]: ${current_state}"
    return 0
  fi

  if [[ "$current_state" == "$CLT_LAST_STATE" ]]; then
    if [[ "$current_state" == "ABSENT" ]]; then
      log "CLT check [after ${step_name}]: ABSENT"
    else
      log "CLT check [after ${step_name}]: unchanged (${current_state})"
    fi
    return 0
  fi

  local transition="${step_name}: ${CLT_LAST_STATE} -> ${current_state}"
  CLT_CHANGED_STEPS+=("$transition")
  if [[ "$CLT_LAST_STATE" == "ABSENT" && "$current_state" != "ABSENT" && -z "$CLT_INTRODUCED_BY" ]]; then
    CLT_INTRODUCED_BY="$step_name"
    printf 'ERROR: Step '\''%s'\'' introduced Xcode Command Line Tools! (%s -> %s)\n' \
      "$step_name" "$CLT_LAST_STATE" "$current_state" >&2
  else
    printf 'WARNING: Step '\''%s'\'' changed Xcode Command Line Tools state! (%s -> %s)\n' \
      "$step_name" "$CLT_LAST_STATE" "$current_state" >&2
  fi
  CLT_LAST_STATE="$current_state"
  if [[ "$STRICT_MODE" -eq 1 && "$current_state" != "ABSENT" ]]; then
    exit 1
  fi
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

# Strict per-app vendor host + path-prefix allowlist so redirects or overrides
# can never fetch arbitrary buckets/paths on shared hosts like storage.googleapis.com.
validate_vendor_url() {
  local app_id="$1"
  local url="$2"
  if [[ "$url" == *$'\n'* || "$url" == *$'\r'* || "$url" == *".."* ]]; then
    return 1
  fi
  if [[ ! "$url" =~ ^https://([a-zA-Z0-9.-]+)/([^#]*)$ ]]; then
    return 1
  fi
  local host="${BASH_REMATCH[1]}"
  local path="${BASH_REMATCH[2]}"
  if [[ "$host" == *"@"* || "$host" == *":"* ]]; then
    return 1
  fi
  case "${app_id}:${host}" in
    antigravity:antigravity.google)
      [[ "$path" =~ ^download/ ]] && return 0 ;;
    antigravity:dl.google.com)
      [[ "$path" =~ ^antigravity/ ]] && return 0 ;;
    antigravity:edgedl.me.gvt1.com|antigravity:redirector.gvt1.com)
      [[ "$path" =~ ^edgedl/ ]] && return 0 ;;
    claude-desktop:claude.ai)
      [[ "$path" =~ ^api/desktop/darwin/ ]] && return 0 ;;
    claude-desktop:downloads.claude.ai)
      [[ "$path" =~ ^releases/darwin/ ]] && return 0 ;;
    claude-desktop:storage.googleapis.com)
      [[ "$path" =~ ^osprey-downloads-c02f6a0d-347c-492b-a752-3e0651722e97/ ]] && return 0 ;;
    chatgpt:persistent.oaistatic.com)
      [[ "$path" =~ ^sidekick/public/ ]] && return 0 ;;
    vscode:code.visualstudio.com)
      [[ "$path" =~ ^sha/download\? ]] && return 0 ;;
    vscode:update.code.visualstudio.com)
      [[ "$path" =~ ^(latest|commit:) ]] && return 0 ;;
    vscode:vscode.download.prss.microsoft.com)
      [[ "$path" =~ ^dbazure/ ]] && return 0 ;;
    vscode:az764295.vo.msecnd.net)
      [[ "$path" =~ ^stable/ ]] && return 0 ;;
    cursor:api2.cursor.sh)
      [[ "$path" =~ ^updates/download/ ]] && return 0 ;;
    cursor:downloader.cursor.sh)
      [[ "$path" =~ ^builds/ ]] && return 0 ;;
    cursor:downloads.cursor.com)
      [[ "$path" =~ ^production/ ]] && return 0 ;;
    windsurf:windsurf-stable.codeium.com)
      [[ "$path" =~ ^api/update/darwin-arm64/ ]] && return 0 ;;
    windsurf:windsurf-stable.codeiumdata.com)
      [[ "$path" =~ ^darwin-arm64- ]] && return 0 ;;
    nodejs:nodejs.org)
      [[ "$path" =~ ^dist/ ]] && return 0 ;;
  esac
  return 1
}

# Manual-redirect HTTPS downloader with `-q` (no ~/.curlrc), hop-by-hop
# host+path validation, and POSIX-portable awk Location parsing.
download_vendor_https() {
  local app_id="$1"
  local url="$2"
  local out_file="$3"
  local max_hops=8
  local hop=0
  local current="$url"
  local hdr_file="${TMP_ROOT}/${app_id}.hdr"

  while (( hop <= max_hops )); do
    if ! validate_vendor_url "$app_id" "$current"; then
      printf 'ERROR: Untrusted vendor URL for %s: %s\n' "$app_id" "$current" >&2
      return 1
    fi
    local status
    if ! status="$(curl -q --silent --show-error --proto "=https" --tlsv1.2 --max-redirs 0 \
      --connect-timeout 15 --max-time 600 -D "$hdr_file" -o "$out_file" -w '%{http_code}' "$current")"; then
      return 1
    fi
    case "$status" in
      200)
        return 0
        ;;
      301|302|303|307|308)
        local loc
        loc="$(awk 'tolower($0) ~ /^location:[[:space:]]*/ { sub(/^[^:]+:[[:space:]]*/, ""); sub(/\r$/, ""); val = $0; found = 1 } END { if (found) print val }' "$hdr_file")"
        if [[ -z "$loc" ]]; then
          return 1
        fi
        current="$loc"
        hop=$((hop + 1))
        ;;
      *)
        return 1
        ;;
    esac
  done
  return 1
}

# Validates zip entries contain no absolute paths, '..' traversal, or symlinks.
# Captures full output before inspection so SIGPIPE from early-exit pipes can
# NEVER mask symlink detection under `set -o pipefail`.
validate_zip_safe() {
  local zip_path="$1"
  local names_out listing_out
  if ! names_out="$(unzip -Z1 "$zip_path" 2>/dev/null)"; then
    return 1
  fi
  if ! listing_out="$(unzip -Z -l "$zip_path" 2>/dev/null)"; then
    return 1
  fi
  local entry
  while IFS= read -r entry; do
    if [[ "$entry" == /* || "$entry" == *".."* ]]; then
      return 1
    fi
  done <<<"$names_out"
  if printf '%s\n' "$listing_out" | awk '
    BEGIN { bad = 0 }
    /^l/ { bad = 1 }
    END { exit bad }
  '; then
    return 0
  fi
  return 1
}

read_bundle_id() {
  local plist="$1"
  if [[ -x "/usr/libexec/PlistBuddy" ]]; then
    /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist" 2>/dev/null || true
  elif command -v defaults >/dev/null 2>&1; then
    defaults read "$plist" CFBundleIdentifier 2>/dev/null || true
  fi
}

# Stages candidate on the destination volume, verifies CFBundleIdentifier,
# deep codesign, exact full-line Identifier / Developer ID Authority /
# TeamIdentifier, clears quarantine on the staged copy, and ONLY THEN performs
# a same-volume atomic mv swap with rollback.
install_verified_app_bundle() {
  local app_id="$1"
  local expected_bundle="$2"
  local expected_bundle_id="$3"
  local expected_team_id="$4"
  local bundle_path="$5"
  local fallback_page="$6"

  if [[ -L "$bundle_path" || ! -d "$bundle_path" ]]; then
    record_fallback "$app_id" "$fallback_page" "bundle is missing or is a symlink"
    return 1
  fi
  local base_name
  base_name="$(basename "$bundle_path")"
  if [[ "$base_name" != "$expected_bundle" ]]; then
    record_fallback "$app_id" "$fallback_page" "unexpected app bundle '${base_name}' (expected '${expected_bundle}')"
    return 1
  fi

  local dest_dir="/Applications"
  if [[ ! -w "$dest_dir" ]]; then
    dest_dir="${HOME}/Applications"
  fi
  if [[ -L "$dest_dir" || ! -d "$dest_dir" ]]; then
    record_fallback "$app_id" "$fallback_page" "destination directory '${dest_dir}' is missing or is a symlink"
    return 1
  fi
  local dest_app="${dest_dir}/${expected_bundle}"
  if [[ -L "$dest_app" ]]; then
    record_fallback "$app_id" "$fallback_page" "destination '${dest_app}' is a symlink"
    return 1
  fi

  # Stage as a sibling on the destination volume BEFORE touching existing dest_app.
  local staged_app="${dest_dir}/.${expected_bundle}.oa-stage.$$"
  if [[ -L "$staged_app" || -e "$staged_app" ]]; then
    record_fallback "$app_id" "$fallback_page" "staging path '${staged_app}' already exists"
    return 1
  fi
  ACTIVE_STAGED_APPS+=("$staged_app")

  if ! ditto "$bundle_path" "$staged_app"; then
    rm -rf "$staged_app"
    record_fallback "$app_id" "$fallback_page" "failed staging ${expected_bundle} onto ${dest_dir}"
    return 1
  fi

  local plist="${staged_app}/Contents/Info.plist"
  if [[ ! -f "$plist" || -L "$plist" ]]; then
    rm -rf "$staged_app"
    record_fallback "$app_id" "$fallback_page" "missing Info.plist in ${expected_bundle}"
    return 1
  fi
  local actual_bundle_id
  actual_bundle_id="$(read_bundle_id "$plist")"
  if [[ "$actual_bundle_id" != "$expected_bundle_id" ]]; then
    rm -rf "$staged_app"
    record_fallback "$app_id" "$fallback_page" "CFBundleIdentifier mismatch ('${actual_bundle_id}' != '${expected_bundle_id}')"
    return 1
  fi

  if ! codesign --verify --deep --strict --verbose=2 "$staged_app" >/dev/null 2>&1; then
    rm -rf "$staged_app"
    record_fallback "$app_id" "$fallback_page" "codesign --verify failed for ${expected_bundle}"
    return 1
  fi

  local sign_info
  if ! sign_info="$(codesign -dv --verbose=4 "$staged_app" 2>&1)"; then
    rm -rf "$staged_app"
    record_fallback "$app_id" "$fallback_page" "codesign -dv failed for ${expected_bundle}"
    return 1
  fi
  if ! grep -Fxq -- "Identifier=${expected_bundle_id}" <<< "$sign_info"; then
    rm -rf "$staged_app"
    record_fallback "$app_id" "$fallback_page" "codesign Identifier mismatch (expected ${expected_bundle_id})"
    return 1
  fi
  if ! grep -Eq '^Authority=Developer ID Application:' <<< "$sign_info"; then
    rm -rf "$staged_app"
    record_fallback "$app_id" "$fallback_page" "missing Developer ID Application signing authority"
    return 1
  fi
  if [[ -n "$expected_team_id" ]] && ! grep -Fxq -- "TeamIdentifier=${expected_team_id}" <<< "$sign_info"; then
    rm -rf "$staged_app"
    record_fallback "$app_id" "$fallback_page" "codesign TeamIdentifier mismatch (expected ${expected_team_id})"
    return 1
  fi

  # Clear quarantine on verified staged bundle before instant same-volume mv swap.
  xattr -dr com.apple.quarantine "$staged_app" 2>/dev/null || true

  local backup_app=""
  if [[ -e "$dest_app" ]]; then
    backup_app="${dest_dir}/.${expected_bundle}.oa-backup.$$"
    if [[ -L "$backup_app" || -e "$backup_app" ]]; then
      rm -rf "$staged_app"
      record_fallback "$app_id" "$fallback_page" "backup path '${backup_app}' already exists"
      return 1
    fi
    ACTIVE_SWAP_DEST="$dest_app"
    ACTIVE_SWAP_BACKUP="$backup_app"
    if ! mv "$dest_app" "$backup_app"; then
      ACTIVE_SWAP_DEST=""
      ACTIVE_SWAP_BACKUP=""
      rm -rf "$staged_app"
      record_fallback "$app_id" "$fallback_page" "failed moving existing ${expected_bundle} to backup"
      return 1
    fi
  fi

  if ! mv "$staged_app" "$dest_app"; then
    rm -rf "$staged_app"
    if [[ -n "$backup_app" && -d "$backup_app" ]]; then
      if mv "$backup_app" "$dest_app" 2>/dev/null; then
        ACTIVE_SWAP_DEST=""
        ACTIVE_SWAP_BACKUP=""
        record_fallback "$app_id" "$fallback_page" "failed atomically swapping verified ${expected_bundle} into ${dest_dir}; restored previous app"
      else
        ACTIVE_SWAP_DEST=""
        ACTIVE_SWAP_BACKUP=""
        record_fallback "$app_id" "$fallback_page" "failed atomically swapping verified ${expected_bundle} into ${dest_dir} AND failed to restore previous app; surviving backup is '${backup_app}'"
      fi
    else
      ACTIVE_SWAP_DEST=""
      ACTIVE_SWAP_BACKUP=""
      record_fallback "$app_id" "$fallback_page" "failed atomically swapping verified ${expected_bundle} into ${dest_dir}"
    fi
    return 1
  fi

  ACTIVE_SWAP_DEST=""
  ACTIVE_SWAP_BACKUP=""
  if [[ -n "$backup_app" && -d "$backup_app" ]]; then
    rm -rf "$backup_app"
  fi
  log "Verified & installed ${expected_bundle} (${expected_bundle_id}) -> ${dest_app}"
  return 0
}

install_from_archive() {
  local app_id="$1"
  local expected_bundle="$2"
  local expected_bundle_id="$3"
  local expected_team_id="$4"
  local url="$5"
  local fallback_page="$6"
  local work="${TMP_ROOT}/${app_id}"
  mkdir -p "$work"

  local artifact="${work}/download.bin"
  log "Downloading ${app_id} from ${url}..."
  if ! download_vendor_https "$app_id" "$url" "$artifact"; then
    record_fallback "$app_id" "$fallback_page" "download failed or untrusted vendor URL/redirect"
    return 0
  fi

  local file_desc
  file_desc="$(file -b "$artifact" 2>/dev/null || true)"
  if grep -qiE 'HTML|ASCII text|UTF-8 text' <<< "$file_desc"; then
    record_fallback "$app_id" "$fallback_page" "vendor returned HTML/text instead of a macOS archive"
    return 0
  fi

  if grep -qi 'Zip archive' <<< "$file_desc"; then
    if ! validate_zip_safe "$artifact"; then
      record_fallback "$app_id" "$fallback_page" "zip failed path-traversal/symlink safety check"
      return 0
    fi
    local unpack="${work}/unzip"
    mkdir -p "$unpack"
    if ! unzip -q "$artifact" -d "$unpack"; then
      record_fallback "$app_id" "$fallback_page" "unzip failed"
      return 0
    fi
    local bundle="${unpack}/${expected_bundle}"
    if [[ ! -d "$bundle" ]]; then
      bundle="$(find "$unpack" -maxdepth 2 -name "$expected_bundle" -type d | head -n 1 || true)"
    fi
    if [[ -z "$bundle" ]]; then
      record_fallback "$app_id" "$fallback_page" "expected '${expected_bundle}' not found inside zip"
      return 0
    fi
    if install_verified_app_bundle "$app_id" "$expected_bundle" "$expected_bundle_id" "$expected_team_id" "$bundle" "$fallback_page"; then
      record_ok "$app_id"
    fi
    return 0
  fi

  local dmg_path="${work}/${app_id}.dmg"
  mv "$artifact" "$dmg_path"
  local mount_point="${work}/mnt"
  mkdir -p "$mount_point"
  if ! hdiutil attach "$dmg_path" -nobrowse -readonly -mountpoint "$mount_point" >/dev/null; then
    record_fallback "$app_id" "$fallback_page" "hdiutil attach failed (unsupported format or vendor URL changed)"
    return 0
  fi
  ACTIVE_MOUNTS+=("$mount_point")

  local bundle="${mount_point}/${expected_bundle}"
  if [[ ! -d "$bundle" ]]; then
    bundle="$(find "$mount_point" -maxdepth 2 -name "$expected_bundle" -type d | head -n 1 || true)"
  fi
  if [[ -n "$bundle" ]]; then
    if install_verified_app_bundle "$app_id" "$expected_bundle" "$expected_bundle_id" "$expected_team_id" "$bundle" "$fallback_page"; then
      record_ok "$app_id"
    fi
  else
    record_fallback "$app_id" "$fallback_page" "expected '${expected_bundle}' not found inside DMG"
  fi
  hdiutil detach "$mount_point" -quiet 2>/dev/null || hdiutil detach "$mount_point" -force -quiet 2>/dev/null || true
}

ensure_standalone_node() {
  if [[ -x "${NODE_DIR}/bin/node" && -x "${NODE_DIR}/bin/npm" ]]; then
    return 0
  fi
  log "Installing standalone official Node.js LTS (darwin-arm64 tarball, SHA-256 verified)..."
  local index_json="${TMP_ROOT}/node-index.json"
  if ! download_vendor_https "nodejs" "https://nodejs.org/dist/index.json" "$index_json"; then
    return 1
  fi

  # Extract the newest LTS release whose JSON "lts" field is a non-empty string
  # (never "lts":false) using pure POSIX tr+sed (zero CLT stubs).
  local node_ver
  node_ver="$(tr -d '\n\r' < "$index_json" | tr '}' '\n' | sed -nE 's/.*"version"[[:space:]]*:[[:space:]]*"(v[0-9]+\.[0-9]+\.[0-9]+)".*"lts"[[:space:]]*:[[:space:]]*"[^"]+".*/\1/p' | head -n 1 || true)"
  if [[ ! "$node_ver" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf 'ERROR: Could not parse an official Node.js LTS version from nodejs.org/dist/index.json\n' >&2
    return 1
  fi

  local tarball="node-${node_ver}-darwin-arm64.tar.gz"
  local base_url="https://nodejs.org/dist/${node_ver}"
  local shasums="${TMP_ROOT}/SHASUMS256.txt"
  local tar_path="${TMP_ROOT}/${tarball}"
  download_vendor_https "nodejs" "${base_url}/SHASUMS256.txt" "$shasums" || return 1
  download_vendor_https "nodejs" "${base_url}/${tarball}" "$tar_path" || return 1

  local expected_sha actual_sha
  expected_sha="$(awk -v f="$tarball" '$2 == f {print tolower($1)}' "$shasums")"
  actual_sha="$(shasum -a 256 "$tar_path" | awk '{print tolower($1)}')"
  if [[ ! "$expected_sha" =~ ^[a-f0-9]{64}$ || "$expected_sha" != "$actual_sha" ]]; then
    printf 'ERROR: Node.js SHA-256 mismatch (expected %s, got %s)\n' "$expected_sha" "$actual_sha" >&2
    return 1
  fi

  rm -rf "$NODE_DIR"
  mkdir -p "$NODE_DIR"
  tar -xzf "$tar_path" -C "$NODE_DIR" --strip-components=1
  ensure_path_in_zshrc
  log "Installed standalone Node.js ${node_ver} into ${NODE_DIR}"
  check_clt_after_step "standalone-node"
}

install_windsurf() {
  local fallback="https://windsurf.com/download"
  local meta_url="${OA_QA_URL_WINDSURF:-https://windsurf-stable.codeium.com/api/update/darwin-arm64/stable/latest}"
  if [[ -n "${OA_QA_URL_WINDSURF:-}" ]]; then
    install_from_archive "windsurf" "Windsurf.app" "com.exafunction.windsurf" "83Z2LHX6Z5" "$meta_url" "$fallback"
    return 0
  fi
  local meta_json="${TMP_ROOT}/windsurf-meta.json"
  if ! download_vendor_https "windsurf" "$meta_url" "$meta_json"; then
    record_fallback "windsurf" "$fallback" "failed to query Windsurf update endpoint"
    return 0
  fi
  local dl_url
  dl_url="$(sed -nE 's/.*"url"[[:space:]]*:[[:space:]]*"(https:\/\/[^"]+)".*/\1/p' "$meta_json" | head -n 1 || true)"
  if [[ -z "$dl_url" ]]; then
    record_fallback "windsurf" "$fallback" "no download URL in Windsurf update metadata"
    return 0
  fi
  install_from_archive "windsurf" "Windsurf.app" "com.exafunction.windsurf" "83Z2LHX6Z5" "$dl_url" "$fallback"
}

install_npm_cli() {
  local app_id="$1"
  local pkg_name="$2"
  local bin_name="$3"
  local fallback="$4"
  log "Installing ${app_id} (${pkg_name}) via SHA-256-verified standalone Node.js npm..."
  if ensure_standalone_node && "${NODE_DIR}/bin/npm" install -g --ignore-scripts=false "$pkg_name"; then
    if [[ -x "${NODE_DIR}/bin/${bin_name}" ]]; then
      ln -sf "${NODE_DIR}/bin/${bin_name}" "${LOCAL_BIN}/${bin_name}"
    fi
    record_ok "$app_id"
  else
    record_fallback "$app_id" "$fallback" "standalone npm install ${pkg_name} failed"
  fi
}

ensure_path_in_zshrc
record_clt_baseline

IFS=',' read -r -a APPS <<<"$SELECTED_APPS_CSV"
for app in "${APPS[@]}"; do
  case "$app" in
    antigravity)
      install_from_archive "antigravity" "Antigravity.app" "com.google.antigravity" "EQHXZ8M8AV" "${OA_QA_URL_ANTIGRAVITY:-https://antigravity.google/download/mac-arm64}" "https://antigravity.google/download"
      ;;
    claude-desktop)
      install_from_archive "claude-desktop" "Claude.app" "com.anthropic.claudefordesktop" "Q6L2SF6Y3G" "${OA_QA_URL_CLAUDE_DESKTOP:-https://claude.ai/api/desktop/darwin/universal/dmg/latest/redirect}" "https://claude.com/download"
      ;;
    chatgpt)
      install_from_archive "chatgpt" "ChatGPT.app" "com.openai.chat" "2DC432GLL2" "${OA_QA_URL_CHATGPT:-https://persistent.oaistatic.com/sidekick/public/ChatGPT_Desktop_public_latest.dmg}" "https://openai.com/chatgpt/download/"
      ;;
    vscode)
      install_from_archive "vscode" "Visual Studio Code.app" "com.microsoft.VSCode" "UBF8T346G9" "${OA_QA_URL_VSCODE:-https://code.visualstudio.com/sha/download?build=stable&os=darwin-arm64}" "https://code.visualstudio.com/download"
      ;;
    cursor)
      install_from_archive "cursor" "Cursor.app" "com.todesktop.230313mzl4w4u92" "VDXQ22DGB9" "${OA_QA_URL_CURSOR:-https://api2.cursor.sh/updates/download/golden/darwin-arm64/cursor/latest}" "https://cursor.com/download"
      ;;
    windsurf)
      install_windsurf
      ;;
    claude-code)
      install_npm_cli "claude-code" "@anthropic-ai/claude-code" "claude" "https://code.claude.com/docs/en/setup"
      ;;
    codex)
      install_npm_cli "codex" "@openai/codex" "codex" "https://developers.openai.com/codex/cli/"
      ;;
    opencode)
      install_npm_cli "opencode" "opencode-ai" "opencode" "https://opencode.ai"
      ;;
    *)
      printf 'ERROR: Unsupported app %s\n' "$app" >&2
      exit 1
      ;;
  esac
  check_clt_after_step "$app"
done

# Post-install CLT-absent assertion before sign-in & sealing.
CLT_FINAL_STATE="$(clt_state_snapshot)"

printf '\n=== Golden Provisioning Summary ===\n'
printf 'Installed (%d): %s\n' "${#INSTALLED[@]}" "${INSTALLED[*]:-none}"
if [[ "${#FALLBACKS[@]}" -gt 0 ]]; then
  printf 'Manual fallback required (%d):\n' "${#FALLBACKS[@]}"
  for entry in "${FALLBACKS[@]}"; do
    printf '  - %s\n' "$entry"
  done
fi
printf 'CLT baseline: %s\n' "$CLT_BASELINE_STATE"
printf 'CLT final:    %s\n' "$CLT_FINAL_STATE"
if [[ "${#CLT_CHANGED_STEPS[@]}" -gt 0 ]]; then
  printf 'CLT state changes (%d):\n' "${#CLT_CHANGED_STEPS[@]}"
  for change in "${CLT_CHANGED_STEPS[@]}"; do
    printf '  - %s\n' "$change"
  done
fi

if [[ "$CLT_FINAL_STATE" != "ABSENT" ]]; then
  if [[ -n "$CLT_INTRODUCED_BY" ]]; then
    printf 'ERROR: Xcode Command Line Tools were introduced during golden provisioning by step '\''%s'\'' (%s)!\n' \
      "$CLT_INTRODUCED_BY" "$CLT_FINAL_STATE" >&2
  elif [[ "$CLT_BASELINE_STATE" != "ABSENT" ]]; then
    printf 'ERROR: Xcode Command Line Tools were already present in the base VM before provisioning (%s).\n' \
      "$CLT_FINAL_STATE" >&2
    printf '  Strip pre-installed CLT before sealing oa-qa-golden:\n' >&2
    printf '    sudo rm -rf /Library/Developer/CommandLineTools /var/db/xcode_select_link && sudo xcode-select --reset\n' >&2
  else
    printf 'ERROR: Xcode Command Line Tools are present after golden provisioning (%s)!\n' \
      "$CLT_FINAL_STATE" >&2
  fi
  exit 1
fi

printf 'CLT check: PASSED (xcode-select -p failed, %s absent, %s absent)\n' "$CLT_DIR" "$XCODE_SELECT_LINK"
printf 'Next: sign into each installed app, then run verify-golden-clean.sh before shutting down.\n'
EOF
  chmod +x "$dest"
}

write_staging_launchers() {
  local stage_dir="$1"
  local staging_host="${2:-}"

  local sh_path="${stage_dir}/launch-oa-staging.sh"
  local cmd_path="${stage_dir}/launch-oa-staging.command"
  refuse_target_collision "$sh_path"
  refuse_target_collision "$cmd_path"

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
  refuse_target_collision "$dest"
  cat <<'EOF' >"$dest"
#!/usr/bin/env bash
set -euo pipefail

# Read-only structural allowlist-only diagnostic collector for staging QA VMs.
# Emits ONLY non-secret structural metadata (OS info, filesystem-only CLT state,
# Desktop bundle metadata, file presence/sizes, and allowlisted MCP server names)
# into a private (0600) report file. NEVER copies raw logs, ~/.oa-bus contents,
# or connector config values/env/headers/tokens.

umask 077

OUT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="${1:-${OUT_DIR}/oa-diagnostics-${STAMP}.txt}"
OUT_PARENT="$(dirname "$OUT_FILE")"

if [[ -L "$OUT_PARENT" || ! -d "$OUT_PARENT" ]]; then
  printf 'ERROR: Refusing to write diagnostics into missing or symlink directory %s\n' "$OUT_PARENT" >&2
  exit 1
fi
if [[ -L "$OUT_FILE" || -e "$OUT_FILE" ]]; then
  printf 'ERROR: Refusing to overwrite pre-existing path or symlink %s\n' "$OUT_FILE" >&2
  exit 1
fi

section() {
  printf '\n==================== %s ====================\n' "$1"
}

# Extracts ONLY allowlisted non-secret MCP server names from a JSON or TOML
# connector config using structural parsing (never printing values, env, URLs,
# headers, args, or tokens). Uses standalone Node.js if installed in ~/.local/node
# or PATH; falls back to safe presence-only reporting (never touches CLT stubs).
list_mcp_server_names() {
  local cfg="$1"
  local node_bin=""
  if [[ -x "${HOME}/.local/node/bin/node" ]]; then
    node_bin="${HOME}/.local/node/bin/node"
  elif command -v node >/dev/null 2>&1; then
    node_bin="$(command -v node)"
  fi

  if [[ "$cfg" == *.toml ]]; then
    # Structural TOML table headers: [mcp_servers.<name>] ONLY.
    local names
    names="$(sed -nE 's/^[[:space:]]*\[mcp_servers\.([A-Za-z0-9._-]+)\][[:space:]]*$/\1/p' "$cfg" 2>/dev/null | sort -u | tr '\n' ',' | sed 's/,$//' || true)"
    printf '%s' "${names:-none}"
    return 0
  fi

  if [[ -n "$node_bin" ]]; then
    "$node_bin" -e '
      const fs = require("node:fs");
      try {
        const d = JSON.parse(fs.readFileSync(0, "utf8"));
        const keys = new Set();
        for (const container of [d && d.mcpServers, d && d.servers, d && d.mcp]) {
          if (container && typeof container === "object" && !Array.isArray(container)) {
            for (const k of Object.keys(container)) {
              if (/^[A-Za-z0-9._:@/-]{1,80}$/.test(k)) keys.add(k);
            }
          }
        }
        process.stdout.write(keys.size ? Array.from(keys).sort().join(",") : "none");
      } catch {
        process.stdout.write("unparseable");
      }
    ' < "$cfg" 2>/dev/null || printf 'unparseable'
  else
    printf 'present (install node for server-name listing)'
  fi
}

# Create OUT_FILE exclusively (O_CREAT|O_EXCL via set -C / noclobber + umask 077)
# so it never truncates existing files and never follows symlinks.
(
  set -o noclobber
  {
  printf 'Open Artifacts Desktop QA Structural Diagnostics (%s)\n' "$STAMP"

  section "macOS Environment"
  uname -sm || true
  if command -v sw_vers >/dev/null 2>&1; then
    sw_vers || true
  fi

  section "Command Line Tools (filesystem-only check)"
  clt_dir="/Library/Developer/CommandLineTools"
  if [[ -L "$clt_dir" ]]; then
    printf 'CommandLineTools directory: PRESENT (symlink)\n'
  elif [[ -d "$clt_dir" ]]; then
    clt_bin_dir="${clt_dir}/usr/bin"
    if [[ -x "${clt_bin_dir}/git" || -e "${clt_bin_dir}/git" ]]; then
      printf 'CommandLineTools directory: PRESENT (full CLT: clt git binary present)\n'
    else
      clt_entries="$(find "$clt_dir" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l | tr -d ' ')"
      if [[ "$clt_entries" == "0" ]]; then
        printf 'CommandLineTools directory: PRESENT (empty directory / stub, 0 entries)\n'
      else
        printf 'CommandLineTools directory: PRESENT (populated directory, %s entries, no clt git binary)\n' "$clt_entries"
      fi
    fi
  elif [[ -e "$clt_dir" ]]; then
    printf 'CommandLineTools directory: PRESENT (non-directory)\n'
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
      if command -v codesign >/dev/null 2>&1; then
        if codesign --verify --deep --strict "$app_path" >/dev/null 2>&1; then
          printf '  codesign: VALID\n'
        else
          printf '  codesign: INVALID_OR_UNSIGNED\n'
        fi
      fi
    fi
  done

  section "Desktop Log Inventory (metadata only, no log contents)"
  for log_dir in \
    "${HOME}/Library/Logs/Open Artifacts" \
    "${HOME}/Library/Application Support/Open Artifacts/logs"; do
    if [[ -d "$log_dir" ]]; then
      file_count="$(find "$log_dir" -maxdepth 2 -type f 2>/dev/null | wc -l | tr -d ' ')"
      printf '%s: present (%s file(s))\n' "$log_dir" "$file_count"
    else
      printf '%s: absent\n' "$log_dir"
    fi
  done

  section "oa-bus State Inventory (metadata only, no file contents)"
  if [[ -d "${HOME}/.oa-bus" ]]; then
    printf '%s/.oa-bus: present\n' "${HOME}"
    while IFS= read -r -d '' f; do
      rel="${f#"${HOME}/.oa-bus/"}"
      bytes="$(wc -c < "$f" 2>/dev/null | tr -d ' ' || printf '0')"
      printf '  %s (%s bytes)\n' "$rel" "$bytes"
    done < <(find "${HOME}/.oa-bus" -maxdepth 3 -type f -print0 2>/dev/null)
  else
    printf '%s/.oa-bus: absent\n' "${HOME}"
  fi

  section "Connector Config Summary (server names only, zero values/env/tokens)"
  for cfg in \
    "${HOME}/Library/Application Support/Claude/claude_desktop_config.json" \
    "${HOME}/.gemini/config/mcp_config.json" \
    "${HOME}/.gemini/antigravity/mcp_config.json" \
    "${HOME}/.cursor/mcp.json" \
    "${HOME}/.codeium/windsurf/mcp_config.json" \
    "${HOME}/.claude.json" \
    "${HOME}/.codex/config.toml" \
    "${HOME}/.config/opencode/opencode.json" \
    "${HOME}/Library/Application Support/Code/User/mcp.json"; do
    if [[ -f "$cfg" ]]; then
      servers="$(list_mcp_server_names "$cfg")"
      printf '%s: present | mcp_servers=[%s]\n' "$cfg" "$servers"
    else
      printf '%s: absent\n' "$cfg"
    fi
  done
  } >"$OUT_FILE"
)
chmod 600 "$OUT_FILE"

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
  if [[ "$image" == "$vm" ]]; then
    die "Refusing VM collision: --image and --vm cannot be identical ('${vm}')"
  fi
  if [[ "$vm" == "$DEFAULT_GOLDEN_VM" ]]; then
    die "Refusing to overwrite protected golden VM '${vm}' via init-base"
  fi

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

  log "Pulling vanilla macOS image '${image}' -> '${vm}'..."
  tart clone "$image" "$vm"
  log "Base VM '${vm}' ready (note: macos-sequoia-vanilla pre-installs Xcode CLT during Cirrus Packer build; strip it during init-golden before sealing)."
}

cmd_init_golden() {
  local base_vm="$DEFAULT_BASE_VM"
  local golden_vm="$DEFAULT_GOLDEN_VM"
  local skip_apps=0
  local apps_explicit=0
  local strict_mode=0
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
  if [[ "$golden_vm" == "$DEFAULT_BASE_VM" ]]; then
    die "Refusing to overwrite protected base VM '${golden_vm}' via init-golden"
  fi
  if [[ "$base_vm" == "$golden_vm" ]]; then
    die "Refusing VM collision: --base and --vm must be distinct ('${base_vm}')"
  fi

  local staging_vm="${golden_vm}-staging"
  validate_vm_name "$staging_vm" "golden staging VM name"
  if [[ "$base_vm" == "$staging_vm" ]]; then
    die "Refusing VM collision: --base cannot match staging VM '${staging_vm}'"
  fi

  if [[ "$dry_run" -eq 1 ]]; then
    log "[dry-run] init-golden: base=${base_vm} staging_vm=${staging_vm} golden_vm=${golden_vm} skip_apps=${skip_apps} strict=${strict_mode}"
    if [[ "$skip_apps" -eq 0 ]]; then
      log "[dry-run] Selected apps (${#SELECTED_APPS[@]}): ${SELECTED_APPS[*]}"
    else
      log "[dry-run] Skipped automated app provisioning (--skip-apps)"
    fi
    log "[dry-run] Would stage VM scripts into a private temp directory (chmod 700)"
    log "[dry-run] Would run: tart clone ${base_vm} ${staging_vm}"
    log "[dry-run] Would run: tart run ${staging_vm} --dir=oa-qa:<private-temp-dir>"
    log "[dry-run] Would promote ${staging_vm} -> ${golden_vm} ONLY after verify-golden-clean.sh writes golden-verified.ok"
    return 0
  fi

  require_tart_host
  if ! tart_vm_exists "$base_vm"; then
    die "Base VM '${base_vm}' not found. Run: scripts/qa/tart-desktop-staging.sh init-base"
  fi
  if tart_vm_exists "$golden_vm" && [[ "$force" -eq 0 ]]; then
    die "Golden VM '${golden_vm}' already exists. Re-run with --force to replace it after verification passes."
  fi
  if tart_vm_exists "$staging_vm"; then
    if [[ "$force" -eq 1 ]]; then
      log "Removing previous staging VM '${staging_vm}' (--force)..."
      tart delete "$staging_vm"
    else
      die "Staging VM '${staging_vm}' already exists. Delete it or re-run with --force."
    fi
  fi

  local stage_dir=""
  make_private_temp_dir stage_dir "oa-qa-golden-stage"
  write_golden_verify_script "${stage_dir}/verify-golden-clean.sh"
  if [[ "$skip_apps" -eq 0 ]]; then
    write_golden_provision_script "${stage_dir}/provision-golden-apps.sh" "$strict_mode" "${SELECTED_APPS[@]}"
  fi

  log "Cloning '${base_vm}' -> '${staging_vm}' (atomic staging VM)..."
  tart clone "$base_vm" "$staging_vm"

  cat <<EOF

=== Golden VM Setup Instructions (${staging_vm} -> ${golden_vm}) ===
Inside the macOS VM Terminal:
EOF
  if [[ "$skip_apps" -eq 0 ]]; then
    cat <<EOF
  0. If the base image pre-installed Xcode CLT (ghcr.io/cirruslabs/macos-sequoia-vanilla:latest does), strip it first so every app step is verified CLT-free:
       sudo rm -rf /Library/Developer/CommandLineTools /var/db/xcode_select_link && sudo xcode-select --reset
  1. Pre-install selected apps (${SELECTED_APPS[*]}) without Homebrew or CLT (logs baseline + per-step CLT status):
       bash "/Volumes/My Shared Files/oa-qa/provision-golden-apps.sh"
  2. Open and sign into your test accounts (Antigravity, Claude Desktop, ChatGPT Desktop, etc.).
  3. Verify the VM is clean and CLT-free before sealing:
       bash "/Volumes/My Shared Files/oa-qa/verify-golden-clean.sh"
  4. Shut down macOS inside the VM. On exit, '${staging_vm}' will be promoted to '${golden_vm}' ONLY if step 3 passed.
EOF
  else
    cat <<EOF
  0. If the base image pre-installed Xcode CLT (ghcr.io/cirruslabs/macos-sequoia-vanilla:latest does), strip it first:
       sudo rm -rf /Library/Developer/CommandLineTools /var/db/xcode_select_link && sudo xcode-select --reset
  1. Manually install & sign into your AI/editor apps (do NOT install Homebrew or Xcode CLT).
  2. Verify the VM is clean and CLT-free before sealing:
       bash "/Volumes/My Shared Files/oa-qa/verify-golden-clean.sh"
  3. Shut down macOS inside the VM. On exit, '${staging_vm}' will be promoted to '${golden_vm}' ONLY if step 2 passed.
EOF
  fi

  tart run "$staging_vm" --dir="oa-qa:${stage_dir}"

  local marker="${stage_dir}/golden-verified.ok"
  if [[ ! -f "$marker" ]] || ! grep -q '^PASSED ' "$marker"; then
    die "Pre-seal verification marker missing or invalid; leaving '${golden_vm}' untouched and keeping '${staging_vm}' for inspection."
  fi

  if tart_vm_exists "$golden_vm"; then
    local backup_vm
    backup_vm="${golden_vm}-backup-$(date -u +%Y%m%d%H%M%S)"
    validate_vm_name "$backup_vm" "golden backup VM name"
    if tart_vm_exists "$backup_vm"; then
      die "Backup VM '${backup_vm}' already exists; refusing to overwrite '${golden_vm}'"
    fi
    log "Moving previous golden VM '${golden_vm}' -> '${backup_vm}' before promotion..."
    tart rename "$golden_vm" "$backup_vm"
    if ! tart rename "$staging_vm" "$golden_vm"; then
      log "Promotion failed; restoring '${backup_vm}' -> '${golden_vm}'..."
      if tart rename "$backup_vm" "$golden_vm" >/dev/null 2>&1; then
        die "Failed to promote '${staging_vm}' to '${golden_vm}'; restored previous golden VM."
      else
        die "Failed to promote '${staging_vm}' to '${golden_vm}' AND failed to restore previous golden VM; surviving backup VM is '${backup_vm}'."
      fi
    fi
    log "Removing backup VM '${backup_vm}' after verified promotion..."
    tart delete "$backup_vm"
  else
    tart rename "$staging_vm" "$golden_vm"
  fi
  log "Promoted verified golden VM '${golden_vm}'."
}

cmd_run() {
  local dmg_path=""
  local fetch_latest=0
  local staging_host=""
  local staging_host_set=0
  local reset_staging=0
  local golden_vm="$DEFAULT_GOLDEN_VM"
  local run_vm="$DEFAULT_RUN_VM"
  local diagnostics_dir="${TMPDIR:-/tmp}/oa-qa-diagnostics"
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
        staging_host_set=1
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
      --diagnostics-dir)
        [[ $# -ge 2 ]] || die "--diagnostics-dir requires a directory path"
        diagnostics_dir="$2"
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

  if [[ "$staging_host_set" -eq 1 ]]; then
    validate_staging_host "$staging_host"
  fi
  validate_vm_name "$golden_vm" "golden VM name"
  validate_vm_name "$run_vm" "run VM name"
  if [[ "$golden_vm" == "$run_vm" ]]; then
    die "Refusing VM collision: --golden and --vm must be distinct ('${golden_vm}')"
  fi
  if [[ "$run_vm" == "$DEFAULT_BASE_VM" || "$run_vm" == "$DEFAULT_GOLDEN_VM" ]]; then
    die "Refusing to use protected VM name '${run_vm}' as ephemeral run VM"
  fi

  if [[ "$dry_run" -eq 1 ]]; then
    if [[ "$fetch_latest" -eq 1 ]]; then
      log "[dry-run] Would fetch latest mac-arm64.dmg + .sha256 from ${DESKTOP_RELEASE_JSON_URL} (redirect-allowlisted, SHA-256 verified) before staging"
    else
      log "[dry-run] Would stage DMG '${dmg_path}' into private shared dir (chmod 700)"
    fi
    if [[ "$reset_staging" -eq 1 ]]; then
      local -a reset_args=(--dry-run)
      if [[ "$staging_host_set" -eq 1 ]]; then
        reset_args=(--host "$staging_host" --dry-run)
      fi
      log "[dry-run] Would invoke staging reset AFTER local preflight:"
      "${SCRIPT_DIR}/reset-staging-qa.sh" "${reset_args[@]}"
    fi
    log "[dry-run] Would stage: launch-oa-staging.sh, launch-oa-staging.command, collect-oa-diagnostics.sh"
    log "[dry-run] Would run: tart clone ${golden_vm} ${run_vm}"
    log "[dry-run] Would run: tart run ${run_vm} --dir=oa-qa:<private-temp-dir>"
    log "[dry-run] Would preserve any oa-diagnostics-*.txt reports into ${diagnostics_dir}"
    return 0
  fi

  # 1. Complete ALL local preflight checks BEFORE touching the staging server.
  require_tart_host
  if ! tart_vm_exists "$golden_vm"; then
    die "Golden VM '${golden_vm}' not found. Run: scripts/qa/tart-desktop-staging.sh init-golden"
  fi
  if tart_vm_exists "$run_vm" && [[ "$force" -eq 0 ]]; then
    die "Run VM '${run_vm}' already exists. Run 'clean' or 'snapshot <name>' first, or pass --force."
  fi

  local stage_dir=""
  make_private_temp_dir stage_dir "oa-qa-run-stage"
  write_staging_launchers "$stage_dir" "$staging_host"
  write_diagnostic_collector "${stage_dir}/collect-oa-diagnostics.sh"

  if [[ "$fetch_latest" -eq 1 ]]; then
    FETCHED_DMG_PATH=""
    fetch_latest_dmg "$stage_dir"
    log "Staged verified DMG: ${FETCHED_DMG_PATH}"
  else
    local dmg_base staged_dmg
    dmg_base="$(basename "$dmg_path")"
    staged_dmg="${stage_dir}/${dmg_base}"
    refuse_target_collision "$staged_dmg"
    cp "$dmg_path" "$staged_dmg"
    log "Staged local DMG: ${staged_dmg}"
  fi

  # 2. Only after local preflight & DMG verification succeed, reset staging if requested.
  if [[ "$reset_staging" -eq 1 ]]; then
    local -a reset_args=()
    if [[ "$staging_host_set" -eq 1 ]]; then
      reset_args+=(--host "$staging_host")
    fi
    log "Invoking staging workspace reset..."
    "${SCRIPT_DIR}/reset-staging-qa.sh" "${reset_args[@]}"
  fi

  # 3. Replace previous run VM (if --force) and launch Tart GUI.
  if tart_vm_exists "$run_vm"; then
    log "Removing previous run VM '${run_vm}' (--force)..."
    tart delete "$run_vm"
  fi
  log "Cloning '${golden_vm}' -> '${run_vm}'..."
  tart clone "$golden_vm" "$run_vm"

  cat <<EOF

=== Staging QA Run (${run_vm}) ===
Inside the macOS VM:
  1. Open /Volumes/My Shared Files/oa-qa/ and mount the staged .dmg, dragging Open Artifacts.app into /Applications.
  2. Launch Desktop in staging mode by double-clicking launch-oa-staging.command
     (or run: bash "/Volumes/My Shared Files/oa-qa/launch-oa-staging.sh").
  3. Capture structural allowlist-only diagnostics anytime with:
     bash "/Volumes/My Shared Files/oa-qa/collect-oa-diagnostics.sh"
EOF

  local tart_rc=0
  tart run "$run_vm" --dir="oa-qa:${stage_dir}" || tart_rc=$?

  # Preserve any collected VM diagnostic reports exclusively (O_CREAT|O_EXCL via
  # noclobber + umask 077) before EXIT cleans up stage_dir — never follow symlinks
  # or overwrite pre-existing files in --diagnostics-dir.
  local report
  local preserved=0
  local preserve_failed=0
  for report in "${stage_dir}"/oa-diagnostics-*.txt; do
    if [[ -f "$report" && ! -L "$report" ]]; then
      prepare_safe_output_dir "$diagnostics_dir"
      local report_base dest_report
      report_base="$(basename "$report")"
      dest_report="${diagnostics_dir}/${report_base}"
      if [[ -L "$dest_report" || -e "$dest_report" ]]; then
        printf 'ERROR: Refusing to overwrite pre-existing path or symlink %s\n' "$dest_report" >&2
        preserve_failed=1
        continue
      fi
      if ! (
        umask 077
        set -o noclobber
        cat "$report" >"$dest_report"
      ); then
        printf 'ERROR: Failed exclusively writing diagnostic report %s\n' "$dest_report" >&2
        preserve_failed=1
        continue
      fi
      chmod 600 "$dest_report"
      log "Preserved VM diagnostic report: ${dest_report}"
      preserved=$((preserved + 1))
    fi
  done
  if [[ "$preserved" -gt 0 ]]; then
    log "Preserved ${preserved} diagnostic report(s) in ${diagnostics_dir}"
  fi
  if [[ "$preserve_failed" -ne 0 && "$tart_rc" -eq 0 ]]; then
    return 1
  fi

  return "$tart_rc"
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
  if [[ "$from_vm" == "$target_vm" ]]; then
    die "Refusing VM collision: source VM and snapshot VM cannot match ('${from_vm}')"
  fi
  if [[ "$target_vm" == "$DEFAULT_BASE_VM" || "$target_vm" == "$DEFAULT_GOLDEN_VM" ]]; then
    die "Refusing to overwrite protected VM '${target_vm}'"
  fi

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
  local dry_run=0

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --vm)
        [[ $# -ge 2 ]] || die "--vm requires a VM name"
        vm="$2"
        shift 2
        ;;
      --force)
        # Accepted for backwards CLI compatibility, but protected VMs stay protected.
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
  if [[ "$vm" == "$DEFAULT_BASE_VM" || "$vm" == "$DEFAULT_GOLDEN_VM" ]]; then
    die "Refusing to delete protected VM '${vm}' via clean (only run/snapshot VMs may be cleaned)"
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

cmd_render_scripts() {
  [[ $# -ge 1 ]] || die "render-scripts requires target: golden or run"
  local kind="$1"
  shift

  local out_dir=""
  local skip_apps=0
  local apps_explicit=0
  local strict_mode=0
  local staging_host=""
  local staging_host_set=0
  SELECTED_APPS=("${ALL_GOLDEN_APPS[@]}")

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --out-dir)
        [[ $# -ge 2 ]] || die "--out-dir requires a directory path"
        out_dir="$2"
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
      --staging-host)
        [[ $# -ge 2 ]] || die "--staging-host requires a hostname"
        staging_host="$2"
        staging_host_set=1
        shift 2
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown option for render-scripts: $1"
        ;;
    esac
  done

  [[ -n "$out_dir" ]] || die "render-scripts requires --out-dir <dir>"
  prepare_safe_output_dir "$out_dir"

  case "$kind" in
    golden)
      if [[ "$skip_apps" -eq 1 && "$apps_explicit" -eq 1 ]]; then
        die "--skip-apps and --apps cannot be combined"
      fi
      write_golden_verify_script "${out_dir}/verify-golden-clean.sh"
      if [[ "$skip_apps" -eq 0 ]]; then
        write_golden_provision_script "${out_dir}/provision-golden-apps.sh" "$strict_mode" "${SELECTED_APPS[@]}"
      fi
      log "Rendered golden VM scripts into ${out_dir}"
      ;;
    run)
      if [[ "$staging_host_set" -eq 1 ]]; then
        validate_staging_host "$staging_host"
      fi
      write_staging_launchers "$out_dir" "$staging_host"
      write_diagnostic_collector "${out_dir}/collect-oa-diagnostics.sh"
      log "Rendered run VM scripts into ${out_dir}"
      ;;
    *)
      die "Unknown render-scripts target '${kind}' (expected 'golden' or 'run')"
      ;;
  esac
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
  render-scripts)
    cmd_render_scripts "$@"
    ;;
  *)
    die "Unknown subcommand '${SUBCOMMAND}'. Run with --help for usage."
    ;;
esac
