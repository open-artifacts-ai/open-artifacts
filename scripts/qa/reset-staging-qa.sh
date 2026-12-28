#!/usr/bin/env bash
set -euo pipefail

# Repeatable staging-only QA workspace reset for Open Artifacts.
# Strictly refuses production or arbitrary targets and uses the real
# staging provisioning control-plane routes (@oa/provisioning-contract):
#   - https://api.open-artifacts-staging.app/v1  (Bearer oat_... token)
#   - https://admin.open-artifacts-staging.app/api/v1 (admin session cookie + CSRF)

readonly STAGING_SUFFIX=".open-artifacts-staging.app"
readonly ALLOWED_STAGING_API_URL="https://api.open-artifacts-staging.app"
readonly ALLOWED_STAGING_ADMIN_URL="https://admin.open-artifacts-staging.app"
readonly DEFAULT_QA_HOST="qa-desktop.open-artifacts-staging.app"
readonly DEFAULT_TIER="trial"
readonly DEFAULT_POLL_TIMEOUT=180
readonly MAX_INSTALL_PAGES=100

# Platform-reserved staging hosts that must never be targeted for reset.
readonly RESERVED_SLUGS_REGEX='^(www|api|admin|app|mail|status|docs|staging|content|auth|broker|login|sso|directory|signup|billing|provisioning|provisioner|admins|administrator|root|superuser|sysadmin|owner|team|staff|official|support|help|helpdesk|contact|security|abuse|trust|safety|legal|privacy|compliance|postmaster|hostmaster|webmaster|noreply|no-reply|info|smtp|imap|pop|mx|account|accounts|signin|sign-in|register|password|verify|oauth|id|identity|open-artifacts|openartifacts|artifacts|dashboard|console|cdn|assets|static|files|health|test|dev|internal|ns1|ns2|hq|oa)$'

usage() {
  cat <<'EOF'
Usage:
  scripts/qa/reset-staging-qa.sh [options]

Resets a dedicated staging QA workspace (*.open-artifacts-staging.app) using the
staging provisioning API so server-side onboarding, empty-library starter, and
connector state start clean alongside a fresh Tart macOS VM.

HARD GUARDRAIL:
  Refuses any host that does not match <slug>.open-artifacts-staging.app,
  refuses reserved staging platform hosts (signup, admin, api, auth, etc.),
  and refuses any control-plane URL other than the staging control plane.

Options:
  --host <host>                Target staging workspace host
                               (default: $OA_STAGING_QA_HOST or qa-desktop.open-artifacts-staging.app)
  --api-url <url>              Staging bearer API origin
                               (default: $OA_STAGING_API_URL or https://api.open-artifacts-staging.app)
  --admin-url <url>            Staging admin session origin
                               (default: $OA_STAGING_ADMIN_URL or https://admin.open-artifacts-staging.app)
  --recreate                   Recreate the workspace via POST /installs after delete+purge
                               (requires --owner-email or OA_STAGING_QA_OWNER_EMAIL)
  --recreate-slug <slug>       Optional slug to create when --recreate is set
                               (useful if the deleted slug is in the 30-day reuse cooldown)
  --owner-email <email>        Owner email for --recreate (or $OA_STAGING_QA_OWNER_EMAIL)
  --tier <trial|team|business> Billing tier for --recreate (default: trial)
  --poll-timeout <seconds>     Max seconds to wait for each provisioning job (default: 180)
  --dry-run                    Validate all inputs and print planned API steps without network calls
  -h, --help                   Show this help text

Environment variables:
  OA_STAGING_ADMIN_TOKEN       Bearer token (oat_...) for https://api.open-artifacts-staging.app/v1
                               with installs:read, installs:write, installs:delete scopes.
  OA_STAGING_ADMIN_SESSION     Admin session cookie value (__Host-oa-admin sid) for
                               https://admin.open-artifacts-staging.app/api/v1.
                               Required by the platform to purge a soft-deleted (deleting)
                               install (requires a sign-in within the last 10 minutes).
  OA_STAGING_QA_HOST           Default value for --host.
  OA_STAGING_QA_OWNER_EMAIL    Default value for --owner-email.
  OA_STAGING_API_URL           Default value for --api-url (must still be staging).
  OA_STAGING_ADMIN_URL         Default value for --admin-url (must still be staging).
  OA_QA_JSON_TOOL              Optional JSON parser override: node or python3.

Examples:
  # Dry-run validation
  scripts/qa/reset-staging-qa.sh --host qa-desktop.open-artifacts-staging.app --dry-run

  # Delete + purge existing staging QA workspace (leaves slug/account ready for fresh signup)
  OA_STAGING_ADMIN_SESSION=... scripts/qa/reset-staging-qa.sh --host qa-desktop.open-artifacts-staging.app

  # Delete + purge + recreate a fresh admin-provisioned staging workspace
  OA_STAGING_ADMIN_SESSION=... scripts/qa/reset-staging-qa.sh \
    --host qa-desktop.open-artifacts-staging.app \
    --recreate --recreate-slug qa-desktop-02 --owner-email qa@example.com --tier trial
EOF
}

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

log() {
  printf '[reset-staging-qa] %s\n' "$*"
}

validate_slug() {
  local slug="$1"
  local label="$2"
  if [[ "$slug" == *$'\n'* || "$slug" == *$'\r'* ]]; then
    die "Invalid ${label}: multiline values are forbidden"
  fi
  if [[ ! "$slug" =~ ^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$ ]]; then
    die "Invalid ${label} '${slug}': must be 1-32 lowercase alphanumeric/hyphen chars starting and ending with a-z0-9"
  fi
  if [[ ${#slug} -ge 4 && "${slug:2:2}" == "--" ]]; then
    die "Invalid ${label} '${slug}': IDNA-reserved '--' at positions 3-4 is forbidden"
  fi
  if [[ "$slug" =~ $RESERVED_SLUGS_REGEX ]]; then
    die "Refusing reserved staging platform host/slug '${slug}'"
  fi
}

validate_staging_host() {
  local host="$1"
  if [[ "$host" == *$'\n'* || "$host" == *$'\r'* ]]; then
    die "Refusing multiline target host"
  fi
  if [[ ! "$host" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.open-artifacts-staging\.app$ ]]; then
    die "Refusing non-staging or invalid target host '${host}': must match <slug>.open-artifacts-staging.app"
  fi
  local slug="${host%"$STAGING_SUFFIX"}"
  validate_slug "$slug" "staging slug"
}

validate_staging_api_url() {
  local url="$1"
  if [[ "$url" != "$ALLOWED_STAGING_API_URL" ]]; then
    die "Refusing non-staging API URL '${url}': only '${ALLOWED_STAGING_API_URL}' is permitted"
  fi
}

validate_staging_admin_url() {
  local url="$1"
  if [[ "$url" != "$ALLOWED_STAGING_ADMIN_URL" ]]; then
    die "Refusing non-staging admin URL '${url}': only '${ALLOWED_STAGING_ADMIN_URL}' is permitted"
  fi
}

validate_secret_safe_for_curl_config() {
  local val="$1"
  local name="$2"
  if [[ "$val" == *$'\n'* || "$val" == *$'\r'* || "$val" == *'"'* || "$val" == *$'\\'* ]]; then
    die "${name} contains unsupported control or quote characters"
  fi
}

validate_email() {
  local email="$1"
  if [[ "$email" == *$'\n'* || "$email" == *$'\r'* ]]; then
    die "Invalid --owner-email: multiline values are forbidden"
  fi
  if [[ ! "$email" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]]; then
    die "Invalid --owner-email '${email}'"
  fi
}

require_json_tool() {
  if [[ -n "${OA_QA_JSON_TOOL:-}" ]]; then
    case "$OA_QA_JSON_TOOL" in
      node|python3)
        command -v "$OA_QA_JSON_TOOL" >/dev/null 2>&1 || die "Requested OA_QA_JSON_TOOL='${OA_QA_JSON_TOOL}' not found in PATH"
        JSON_TOOL="$OA_QA_JSON_TOOL"
        return 0
        ;;
      *)
        die "Invalid OA_QA_JSON_TOOL '${OA_QA_JSON_TOOL}': must be 'node' or 'python3'"
        ;;
    esac
  fi
  if command -v node >/dev/null 2>&1; then
    JSON_TOOL="node"
  elif command -v python3 >/dev/null 2>&1; then
    JSON_TOOL="python3"
  else
    die "Either node or python3 is required for JSON parsing"
  fi
}

generate_request_id() {
  local suffix
  if [[ "${JSON_TOOL:-}" == "node" ]]; then
    suffix="$(node -e 'const c = require("node:crypto"); process.stdout.write(c.randomBytes(12).toString("hex"));')"
  elif command -v python3 >/dev/null 2>&1; then
    suffix="$(python3 -c 'import secrets; print(secrets.token_hex(12), end="")')"
  else
    suffix="$(date +%s)$$-${RANDOM}"
  fi
  printf 'qa-reset-%s' "$suffix"
}

# All JSON parsing and encoding passes payloads exclusively on stdin so
# tokens, CSRF values, or server responses NEVER appear in process argv.
build_delete_or_purge_body() {
  local req_id="$1"
  local slug="$2"
  if [[ "$JSON_TOOL" == "node" ]]; then
    printf '%s\n%s\n' "$req_id" "$slug" | node -e '
      const fs = require("node:fs");
      const [requestId, confirmSlug] = fs.readFileSync(0, "utf8").split("\n");
      process.stdout.write(JSON.stringify({ requestId, confirmSlug }));
    '
  else
    printf '%s\n%s\n' "$req_id" "$slug" | python3 -c '
import json, sys
lines = sys.stdin.read().split("\n")
sys.stdout.write(json.dumps({"requestId": lines[0], "confirmSlug": lines[1]}))
'
  fi
}

build_create_body() {
  local req_id="$1"
  local slug="$2"
  local email="$3"
  local tier="$4"
  if [[ "$JSON_TOOL" == "node" ]]; then
    printf '%s\n%s\n%s\n%s\n' "$req_id" "$slug" "$email" "$tier" | node -e '
      const fs = require("node:fs");
      const [requestId, slug, ownerEmail, tier] = fs.readFileSync(0, "utf8").split("\n");
      process.stdout.write(JSON.stringify({
        requestId,
        slug,
        ownerEmail,
        tier,
        auth: { providers: ["google", "email"], domains: [] },
      }));
    '
  else
    printf '%s\n%s\n%s\n%s\n' "$req_id" "$slug" "$email" "$tier" | python3 -c '
import json, sys
lines = sys.stdin.read().split("\n")
sys.stdout.write(json.dumps({
    "requestId": lines[0],
    "slug": lines[1],
    "ownerEmail": lines[2],
    "tier": lines[3],
    "auth": {"providers": ["google", "email"], "domains": []},
}))
'
  fi
}

json_get() {
  local json="$1"
  local expr="$2"
  if [[ "$JSON_TOOL" == "node" ]]; then
    printf '%s' "$json" | node -e '
      const fs = require("node:fs");
      const raw = fs.readFileSync(0, "utf8");
      let data;
      try { data = JSON.parse(raw); } catch { process.exit(0); }
      let cur = data;
      for (const k of process.argv[1].split(".")) {
        if (cur == null || typeof cur !== "object") { cur = ""; break; }
        cur = cur[k];
      }
      if (cur !== null && cur !== undefined && typeof cur !== "object") {
        process.stdout.write(String(cur));
      }
    ' "$expr"
  else
    printf '%s' "$json" | python3 -c '
import json, sys
raw = sys.stdin.read()
try:
    data = json.loads(raw)
except Exception:
    sys.exit(0)
cur = data
for k in sys.argv[1].split("."):
    if not isinstance(cur, dict) or k not in cur:
        cur = ""
        break
    cur = cur[k]
if cur is not None and not isinstance(cur, (dict, list)):
    sys.stdout.write(str(cur))
' "$expr"
  fi
}

url_encode_stdin() {
  local val="$1"
  if [[ "$JSON_TOOL" == "node" ]]; then
    printf '%s' "$val" | node -e '
      const fs = require("node:fs");
      process.stdout.write(encodeURIComponent(fs.readFileSync(0, "utf8")));
    '
  else
    printf '%s' "$val" | python3 -c '
import sys, urllib.parse
sys.stdout.write(urllib.parse.quote(sys.stdin.read(), safe=""))
'
  fi
}

# Extracts ONLY allowlisted known control-plane error codes (never arbitrary
# strings, echoed tokens, or raw response bodies).
extract_structured_error() {
  local json="$1"
  if [[ "$JSON_TOOL" == "node" ]]; then
    printf '%s' "$json" | node -e '
      const fs = require("node:fs");
      const ALLOWED = new Set([
        "unauthenticated", "forbidden", "reauth_required", "csrf_failed",
        "not_found", "rate_limited", "invalid_input", "payload_too_large",
        "unsupported_media_type", "confirm_mismatch", "slug_invalid",
        "slug_reserved", "slug_taken", "idempotency_conflict",
        "job_in_progress", "invalid_state", "grace_expired",
        "downgrade_refused", "release_ahead_of_platform", "signup_limit",
        "token_limit", "release_not_published", "turnstile_failed",
        "signups_closed", "unavailable", "internal", "release_unverified",
        "prod_dirty", "lease_held", "revoke_pending", "token_invalid",
        "upgrade_rolled_back", "upgrade_incomplete", "canceled", "run_dead",
        "domain_codes_refused", "migration_held", "restore_point_failed",
        "do_step_required", "turnstile_missing", "mode_not_live",
        "leave_d1_refused", "copy_incomplete", "copy_not_dual",
        "copy_markers", "copy_key_not_live", "copy_key_left", "cf_error",
        "admin_session", "queued", "running", "done", "failed",
        "ok", "taken", "cooling", "invalid", "reserved"
      ]);
      let d;
      try { d = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.stdout.write("unparseable_response"); process.exit(0); }
      if (!d || typeof d !== "object" || Array.isArray(d)) { process.stdout.write("unknown"); process.exit(0); }
      const parts = [];
      const add = (k, v) => {
        if (typeof v !== "string" || v.length === 0) return;
        parts.push(k + "=" + (ALLOWED.has(v) ? v : "redacted_error"));
      };
      add("code", d.code);
      add("status", d.status);
      add("lastErrorCode", d.lastErrorCode);
      if (typeof d.error === "string") add("error", d.error);
      else if (d.error && typeof d.error === "object") add("error", d.error.code);
      if (d.details && typeof d.details === "object") add("needs", d.details.needs);
      process.stdout.write(parts.length ? parts.join(" ") : "unknown");
    '
  else
    printf '%s' "$json" | python3 -c '
import json, sys
ALLOWED = {
    "unauthenticated", "forbidden", "reauth_required", "csrf_failed",
    "not_found", "rate_limited", "invalid_input", "payload_too_large",
    "unsupported_media_type", "confirm_mismatch", "slug_invalid",
    "slug_reserved", "slug_taken", "idempotency_conflict",
    "job_in_progress", "invalid_state", "grace_expired",
    "downgrade_refused", "release_ahead_of_platform", "signup_limit",
    "token_limit", "release_not_published", "turnstile_failed",
    "signups_closed", "unavailable", "internal", "release_unverified",
    "prod_dirty", "lease_held", "revoke_pending", "token_invalid",
    "upgrade_rolled_back", "upgrade_incomplete", "canceled", "run_dead",
    "domain_codes_refused", "migration_held", "restore_point_failed",
    "do_step_required", "turnstile_missing", "mode_not_live",
    "leave_d1_refused", "copy_incomplete", "copy_not_dual",
    "copy_markers", "copy_key_not_live", "copy_key_left", "cf_error",
    "admin_session", "queued", "running", "done", "failed",
    "ok", "taken", "cooling", "invalid", "reserved",
}
try:
    d = json.loads(sys.stdin.read())
except Exception:
    sys.stdout.write("unparseable_response")
    sys.exit(0)
if not isinstance(d, dict):
    sys.stdout.write("unknown")
    sys.exit(0)
parts = []
def add(k, v):
    if isinstance(v, str) and v:
        parts.append(k + "=" + (v if v in ALLOWED else "redacted_error"))
add("code", d.get("code"))
add("status", d.get("status"))
add("lastErrorCode", d.get("lastErrorCode"))
err = d.get("error")
if isinstance(err, str):
    add("error", err)
elif isinstance(err, dict):
    add("error", err.get("code"))
det = d.get("details")
if isinstance(det, dict):
    add("needs", det.get("needs"))
sys.stdout.write(" ".join(parts) if parts else "unknown")
'
  fi
}

# Parses one page of GET /installs from stdin; fails closed on invalid JSON or
# missing `items` array (never prints raw server body). On success prints:
#   line 1: "<id>\t<state>\t<activeJobId>" (empty if not matched on this page)
#   line 2: "<nextCursor>" (empty if no next page)
parse_installs_page() {
  local json="$1"
  local slug="$2"
  local host="$3"
  if [[ "$JSON_TOOL" == "node" ]]; then
    printf '%s' "$json" | node -e '
      const fs = require("node:fs");
      let data;
      try {
        data = JSON.parse(fs.readFileSync(0, "utf8"));
      } catch {
        process.stderr.write("invalid_installs_json");
        process.exit(1);
      }
      if (!data || typeof data !== "object" || !Array.isArray(data.items)) {
        process.stderr.write("missing_items_array");
        process.exit(1);
      }
      if (data.nextCursor !== null && data.nextCursor !== undefined && typeof data.nextCursor !== "string") {
        process.stderr.write("invalid_next_cursor");
        process.exit(1);
      }
      const slug = process.argv[1];
      const host = process.argv[2];
      const match = data.items.find(
        (it) => it && typeof it === "object" && it.slug === slug && it.appHost === host && it.state !== "deleted"
      );
      const line1 = match
        ? [match.id || "", match.state || "", match.activeJobId || ""].join("\t")
        : "";
      const line2 = typeof data.nextCursor === "string" ? data.nextCursor : "";
      process.stdout.write(line1 + "\n" + line2 + "\n");
    ' "$slug" "$host"
  else
    printf '%s' "$json" | python3 -c '
import json, sys
try:
    data = json.loads(sys.stdin.read())
except Exception:
    sys.stderr.write("invalid_installs_json")
    sys.exit(1)
if not isinstance(data, dict) or not isinstance(data.get("items"), list):
    sys.stderr.write("missing_items_array")
    sys.exit(1)
next_cur = data.get("nextCursor")
if next_cur is not None and not isinstance(next_cur, str):
    sys.stderr.write("invalid_next_cursor")
    sys.exit(1)
slug, host = sys.argv[1], sys.argv[2]
line1 = ""
for it in data["items"]:
    if isinstance(it, dict) and it.get("slug") == slug and it.get("appHost") == host and it.get("state") != "deleted":
        inst_id = it.get("id") or ""
        inst_state = it.get("state") or ""
        active_job = it.get("activeJobId") or ""
        line1 = "\t".join([str(inst_id), str(inst_state), str(active_job)])
        break
line2 = next_cur if isinstance(next_cur, str) else ""
sys.stdout.write(line1 + "\n" + line2 + "\n")
' "$slug" "$host"
  fi
}

# Executes an HTTP request against the staging control plane:
# - `-q` is FIRST to disable ~/.curlrc.
# - Auth headers and CSRF token go ONLY via `--config -` on stdin (never argv).
# Sets global HTTP_STATUS and HTTP_BODY.
HTTP_STATUS=""
HTTP_BODY=""
api_request() {
  local mode="$1"    # "bearer" | "admin"
  local method="$2"  # GET | POST
  local path="$3"    # e.g. /me, /installs?q=...
  local body="${4:-}"
  local csrf="${5:-}"

  local url
  local -a curl_args=(
    -q
    --silent
    --show-error
    --proto "=https"
    --tlsv1.2
    --max-redirs 0
    --connect-timeout 15
    --max-time 60
    --request "$method"
    --write-out $'\n%{http_code}'
    --config -
  )

  local cfg=""
  if [[ "$mode" == "bearer" ]]; then
    url="${API_URL}/v1${path}"
    cfg+=$'header = "Authorization: Bearer '"${OA_STAGING_ADMIN_TOKEN}"$'"\n'
  elif [[ "$mode" == "admin" ]]; then
    url="${ADMIN_URL}/api/v1${path}"
    cfg+=$'header = "Cookie: __Host-oa-admin='"${OA_STAGING_ADMIN_SESSION}"$'"\n'
    if [[ "$method" != "GET" ]]; then
      cfg+=$'header = "Origin: '"${ADMIN_URL}"$'"\n'
      cfg+=$'header = "Sec-Fetch-Site: same-origin"\n'
      if [[ -n "$csrf" ]]; then
        cfg+=$'header = "x-csrf-token: '"${csrf}"$'"\n'
      fi
    fi
  else
    die "Internal error: unknown auth mode '${mode}'"
  fi

  if [[ -n "$body" ]]; then
    cfg+=$'header = "Content-Type: application/json"\n'
    curl_args+=(--data-raw "$body")
  fi

  local raw
  if ! raw="$(printf '%s' "$cfg" | curl "${curl_args[@]}" "$url" 2>/dev/null)"; then
    die "HTTP ${method} ${url} transport failed"
  fi

  HTTP_STATUS="${raw##*$'\n'}"
  HTTP_BODY="${raw%$'\n'*}"
}

wait_for_job() {
  local mode="$1"
  local job_id="$2"
  local label="$3"
  local deadline=$(( $(date +%s) + POLL_TIMEOUT ))

  while true; do
    api_request "$mode" "GET" "/jobs/${job_id}"
    if [[ "$HTTP_STATUS" != "200" ]]; then
      die "Failed polling ${label} job ${job_id} (HTTP ${HTTP_STATUS}; $(extract_structured_error "$HTTP_BODY"))"
    fi
    local status
    status="$(json_get "$HTTP_BODY" "status")"
    case "$status" in
      done)
        log "${label} job ${job_id} done"
        return 0
        ;;
      failed)
        local err_code
        err_code="$(json_get "$HTTP_BODY" "lastErrorCode")"
        if [[ -z "$err_code" ]]; then
          err_code="$(json_get "$HTTP_BODY" "error.code")"
        fi
        die "${label} job ${job_id} failed (lastErrorCode=${err_code:-unknown})"
        ;;
      queued|running)
        if (( $(date +%s) >= deadline )); then
          die "Timed out waiting for ${label} job ${job_id} after ${POLL_TIMEOUT}s (last status: ${status})"
        fi
        sleep 2
        ;;
      *)
        die "Unexpected status '${status}' for ${label} job ${job_id}"
        ;;
    esac
  done
}

verify_staging_env() {
  local mode="$1"
  api_request "$mode" "GET" "/me"
  if [[ "$HTTP_STATUS" != "200" ]]; then
    die "Auth check GET /me (${mode}) failed (HTTP ${HTTP_STATUS}; $(extract_structured_error "$HTTP_BODY"))"
  fi
  local env_name
  env_name="$(json_get "$HTTP_BODY" "env")"
  if [[ "$env_name" != "staging" ]]; then
    die "Refusing to proceed: control plane reported env='${env_name}' (expected 'staging')"
  fi
  if [[ "$mode" == "admin" ]]; then
    ADMIN_CSRF="$(json_get "$HTTP_BODY" "csrf")"
    if [[ -z "$ADMIN_CSRF" ]]; then
      die "Admin session /me response did not include a CSRF token"
    fi
    validate_secret_safe_for_curl_config "$ADMIN_CSRF" "admin CSRF token"
  fi
}

find_live_install_paginated() {
  local mode="$1"
  local slug="$2"
  local host="$3"
  local cursor=""
  local page=0

  MATCH_LINE=""
  while (( page < MAX_INSTALL_PAGES )); do
    page=$((page + 1))
    local query="/installs?q=${slug}&limit=100"
    if [[ -n "$cursor" ]]; then
      local encoded_cursor
      encoded_cursor="$(url_encode_stdin "$cursor")"
      query+="&cursor=${encoded_cursor}"
    fi
    api_request "$mode" "GET" "$query"
    if [[ "$HTTP_STATUS" != "200" ]]; then
      die "Failed listing installs page ${page} (HTTP ${HTTP_STATUS}; $(extract_structured_error "$HTTP_BODY"))"
    fi

    local parsed
    if ! parsed="$(parse_installs_page "$HTTP_BODY" "$slug" "$host")"; then
      die "Failed parsing /installs response on page ${page} (invalid or unexpected payload)"
    fi
    local match_line="${parsed%%$'\n'*}"
    local rest="${parsed#*$'\n'}"
    local next_cursor="${rest%%$'\n'*}"

    if [[ -n "$match_line" ]]; then
      MATCH_LINE="$match_line"
      return 0
    fi
    if [[ -z "$next_cursor" ]]; then
      return 0
    fi
    cursor="$next_cursor"
  done
  die "Exceeded pagination safety limit (${MAX_INSTALL_PAGES} pages) searching for ${host}"
}

HOST="${OA_STAGING_QA_HOST:-$DEFAULT_QA_HOST}"
API_URL="${OA_STAGING_API_URL:-$ALLOWED_STAGING_API_URL}"
ADMIN_URL="${OA_STAGING_ADMIN_URL:-$ALLOWED_STAGING_ADMIN_URL}"
RECREATE=0
RECREATE_SLUG=""
OWNER_EMAIL="${OA_STAGING_QA_OWNER_EMAIL:-}"
TIER="$DEFAULT_TIER"
POLL_TIMEOUT="$DEFAULT_POLL_TIMEOUT"
DRY_RUN=0
ADMIN_CSRF=""
JSON_TOOL=""
MATCH_LINE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)
      [[ $# -ge 2 ]] || die "--host requires a value"
      HOST="$2"
      shift 2
      ;;
    --api-url)
      [[ $# -ge 2 ]] || die "--api-url requires a value"
      API_URL="$2"
      shift 2
      ;;
    --admin-url)
      [[ $# -ge 2 ]] || die "--admin-url requires a value"
      ADMIN_URL="$2"
      shift 2
      ;;
    --recreate)
      RECREATE=1
      shift
      ;;
    --recreate-slug)
      [[ $# -ge 2 ]] || die "--recreate-slug requires a value"
      RECREATE_SLUG="$2"
      shift 2
      ;;
    --owner-email)
      [[ $# -ge 2 ]] || die "--owner-email requires a value"
      OWNER_EMAIL="$2"
      shift 2
      ;;
    --tier)
      [[ $# -ge 2 ]] || die "--tier requires a value"
      TIER="$2"
      shift 2
      ;;
    --poll-timeout)
      [[ $# -ge 2 ]] || die "--poll-timeout requires a value"
      POLL_TIMEOUT="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

# 1. Strict guardrails & full input validation BEFORE any auth or network operation.
validate_staging_host "$HOST"
validate_staging_api_url "$API_URL"
validate_staging_admin_url "$ADMIN_URL"

SLUG="${HOST%"$STAGING_SUFFIX"}"
TARGET_RECREATE_SLUG="${RECREATE_SLUG:-$SLUG}"
if [[ -n "$RECREATE_SLUG" ]]; then
  validate_slug "$RECREATE_SLUG" "recreate slug"
fi

if [[ ! "$POLL_TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
  die "Invalid --poll-timeout '${POLL_TIMEOUT}': must be a positive integer"
fi

case "$TIER" in
  trial|team|business) ;;
  *) die "Invalid --tier '${TIER}': must be trial, team, or business" ;;
esac

if [[ "$RECREATE" -eq 1 ]]; then
  if [[ -z "$OWNER_EMAIL" ]]; then
    die "--recreate requires --owner-email <email> (or OA_STAGING_QA_OWNER_EMAIL)"
  fi
  validate_email "$OWNER_EMAIL"
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  log "[dry-run] Target host validated: ${HOST} (slug=${SLUG})"
  log "[dry-run] Staging API origin: ${API_URL} (/v1)"
  log "[dry-run] Staging Admin origin: ${ADMIN_URL} (/api/v1)"
  log "[dry-run] Plan:"
  log "  1. Verify GET /me reports env == \"staging\""
  log "  2. Lookup live install via paginated GET /installs?q=${SLUG}&limit=100 matching appHost=${HOST}"
  log "  3. If state is active/suspended: POST /installs/<id>/delete (confirmSlug=${SLUG}) and wait for job status == \"done\""
  log "  4. Purge install: POST ${ADMIN_URL}/api/v1/installs/<id>/purge (for deleting installs) or POST /installs/<id>/purge (for failed installs) and wait for job status == \"done\""
  if [[ "$RECREATE" -eq 1 ]]; then
    log "  5. Check GET /slugs/${TARGET_RECREATE_SLUG} returns status == \"ok\""
    log "  6. Recreate via POST /installs (slug=${TARGET_RECREATE_SLUG}, tier=${TIER}, ownerEmail=${OWNER_EMAIL}) and wait for create job status == \"done\""
  else
    log "  5. Skip recreate (--recreate not set); ready for clean self-serve signup at https://signup.open-artifacts-staging.app"
  fi
  exit 0
fi

# 2. Live execution prerequisites & secret hygiene.
require_json_tool
command -v curl >/dev/null 2>&1 || die "curl is required"

HAS_BEARER=0
HAS_ADMIN=0
if [[ -n "${OA_STAGING_ADMIN_TOKEN:-}" ]]; then
  validate_secret_safe_for_curl_config "$OA_STAGING_ADMIN_TOKEN" "OA_STAGING_ADMIN_TOKEN"
  HAS_BEARER=1
fi
if [[ -n "${OA_STAGING_ADMIN_SESSION:-}" ]]; then
  validate_secret_safe_for_curl_config "$OA_STAGING_ADMIN_SESSION" "OA_STAGING_ADMIN_SESSION"
  HAS_ADMIN=1
fi
if [[ "$HAS_BEARER" -eq 0 && "$HAS_ADMIN" -eq 0 ]]; then
  die "Set OA_STAGING_ADMIN_TOKEN (bearer oat_...) and/or OA_STAGING_ADMIN_SESSION (__Host-oa-admin sid). Run with --help for details."
fi

PRIMARY_MODE="bearer"
if [[ "$HAS_ADMIN" -eq 1 ]]; then
  PRIMARY_MODE="admin"
fi

log "Verifying staging control plane (${PRIMARY_MODE} auth)..."
verify_staging_env "$PRIMARY_MODE"

log "Looking up live staging install for ${HOST}..."
find_live_install_paginated "$PRIMARY_MODE" "$SLUG" "$HOST"

if [[ -z "$MATCH_LINE" ]]; then
  log "No live staging install found for ${HOST}; already clean."
else
  IFS=$'\t' read -r INSTALL_ID INSTALL_STATE ACTIVE_JOB_ID <<<"$MATCH_LINE"
  log "Found install ${INSTALL_ID} (state=${INSTALL_STATE})"

  if [[ -n "$ACTIVE_JOB_ID" ]]; then
    log "Waiting for active job ${ACTIVE_JOB_ID} before reset..."
    wait_for_job "$PRIMARY_MODE" "$ACTIVE_JOB_ID" "active"
    api_request "$PRIMARY_MODE" "GET" "/installs/${INSTALL_ID}"
    if [[ "$HTTP_STATUS" != "200" ]]; then
      die "Failed re-reading install ${INSTALL_ID} (HTTP ${HTTP_STATUS}; $(extract_structured_error "$HTTP_BODY"))"
    fi
    INSTALL_STATE="$(json_get "$HTTP_BODY" "state")"
  fi

  # Preflight before soft-delete: purging a soft-deleted install requires an admin session.
  if [[ ( "$INSTALL_STATE" == "active" || "$INSTALL_STATE" == "suspended" || "$INSTALL_STATE" == "deleting" ) && "$HAS_ADMIN" -eq 0 ]]; then
    die "Install ${INSTALL_ID} (state=${INSTALL_STATE}) requires OA_STAGING_ADMIN_SESSION (__Host-oa-admin sid signed in within 10 minutes) to complete purge via ${ADMIN_URL}/installs/${INSTALL_ID}; refusing to leave install half-deleted."
  fi

  if [[ "$INSTALL_STATE" == "active" || "$INSTALL_STATE" == "suspended" ]]; then
    log "Soft-deleting staging install ${INSTALL_ID} (${HOST})..."
    DEL_BODY="$(build_delete_or_purge_body "$(generate_request_id)" "$SLUG")"
    api_request "$PRIMARY_MODE" "POST" "/installs/${INSTALL_ID}/delete" "$DEL_BODY" "$ADMIN_CSRF"
    if [[ "$HTTP_STATUS" != "202" ]]; then
      die "Failed deleting install ${INSTALL_ID} (HTTP ${HTTP_STATUS}; $(extract_structured_error "$HTTP_BODY"))"
    fi
    DEL_JOB_ID="$(json_get "$HTTP_BODY" "jobId")"
    wait_for_job "$PRIMARY_MODE" "$DEL_JOB_ID" "delete"
    INSTALL_STATE="deleting"
  fi

  if [[ "$INSTALL_STATE" == "failed" ]]; then
    log "Purging failed staging install ${INSTALL_ID} (${HOST})..."
    PURGE_BODY="$(build_delete_or_purge_body "$(generate_request_id)" "$SLUG")"
    api_request "$PRIMARY_MODE" "POST" "/installs/${INSTALL_ID}/purge" "$PURGE_BODY" "$ADMIN_CSRF"
    if [[ "$HTTP_STATUS" != "202" ]]; then
      die "Failed purging failed install ${INSTALL_ID} (HTTP ${HTTP_STATUS}; $(extract_structured_error "$HTTP_BODY"))"
    fi
    PURGE_JOB_ID="$(json_get "$HTTP_BODY" "jobId")"
    wait_for_job "$PRIMARY_MODE" "$PURGE_JOB_ID" "purge"
    INSTALL_STATE="deleted"
  elif [[ "$INSTALL_STATE" == "deleting" ]]; then
    if [[ -z "$ADMIN_CSRF" ]]; then
      verify_staging_env "admin"
    fi
    log "Purging soft-deleted staging install ${INSTALL_ID} (${HOST}) via ${ADMIN_URL}..."
    PURGE_BODY="$(build_delete_or_purge_body "$(generate_request_id)" "$SLUG")"
    api_request "admin" "POST" "/installs/${INSTALL_ID}/purge" "$PURGE_BODY" "$ADMIN_CSRF"
    if [[ "$HTTP_STATUS" != "202" ]]; then
      die "Failed purging deleting install ${INSTALL_ID} (HTTP ${HTTP_STATUS}; $(extract_structured_error "$HTTP_BODY"))"
    fi
    PURGE_JOB_ID="$(json_get "$HTTP_BODY" "jobId")"
    wait_for_job "admin" "$PURGE_JOB_ID" "purge"
    INSTALL_STATE="deleted"
  elif [[ "$INSTALL_STATE" != "deleted" ]]; then
    die "Install ${INSTALL_ID} is in unexpected state '${INSTALL_STATE}'; inspect ${ADMIN_URL}/installs/${INSTALL_ID}"
  fi
fi

if [[ "$RECREATE" -eq 1 ]]; then
  log "Checking slug availability for '${TARGET_RECREATE_SLUG}'..."
  api_request "$PRIMARY_MODE" "GET" "/slugs/${TARGET_RECREATE_SLUG}"
  if [[ "$HTTP_STATUS" != "200" ]]; then
    die "Slug check failed for '${TARGET_RECREATE_SLUG}' (HTTP ${HTTP_STATUS}; $(extract_structured_error "$HTTP_BODY"))"
  fi
  SLUG_STATUS="$(json_get "$HTTP_BODY" "status")"
  if [[ "$SLUG_STATUS" != "ok" ]]; then
    die "Slug '${TARGET_RECREATE_SLUG}' is currently '${SLUG_STATUS}' (expected 'ok'; purged slugs settle for 2 minutes and enter a 30-day cooldown for admin creates). Pass --recreate-slug <fresh-slug> or run self-serve signup at https://signup.open-artifacts-staging.app."
  fi

  log "Creating fresh staging install https://${TARGET_RECREATE_SLUG}${STAGING_SUFFIX} (tier=${TIER})..."
  CREATE_BODY="$(build_create_body "$(generate_request_id)" "$TARGET_RECREATE_SLUG" "$OWNER_EMAIL" "$TIER")"
  api_request "$PRIMARY_MODE" "POST" "/installs" "$CREATE_BODY" "$ADMIN_CSRF"
  if [[ "$HTTP_STATUS" != "202" ]]; then
    die "Failed creating staging install '${TARGET_RECREATE_SLUG}' (HTTP ${HTTP_STATUS}; $(extract_structured_error "$HTTP_BODY"))"
  fi
  CREATE_JOB_ID="$(json_get "$HTTP_BODY" "jobId")"
  NEW_INSTALL_ID="$(json_get "$HTTP_BODY" "installId")"
  wait_for_job "$PRIMARY_MODE" "$CREATE_JOB_ID" "create"
  log "Recreated staging QA workspace: https://${TARGET_RECREATE_SLUG}${STAGING_SUFFIX} (installId=${NEW_INSTALL_ID})"
else
  log "Staging QA reset complete for ${HOST}."
fi
