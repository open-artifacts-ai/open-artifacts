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
readonly DEFAULT_TIER="free"
readonly DEFAULT_POLL_TIMEOUT=180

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
  --host <host>             Target staging workspace host
                            (default: $OA_STAGING_QA_HOST or qa-desktop.open-artifacts-staging.app)
  --api-url <url>           Staging bearer API origin
                            (default: $OA_STAGING_API_URL or https://api.open-artifacts-staging.app)
  --admin-url <url>         Staging admin session origin
                            (default: $OA_STAGING_ADMIN_URL or https://admin.open-artifacts-staging.app)
  --recreate                Recreate the workspace via POST /installs after delete+purge
                            (requires --owner-email or OA_STAGING_QA_OWNER_EMAIL)
  --recreate-slug <slug>    Optional slug to create when --recreate is set
                            (useful if the deleted slug is in the 30-day reuse cooldown)
  --owner-email <email>     Owner email for --recreate (or $OA_STAGING_QA_OWNER_EMAIL)
  --tier <free|pro|team>    Billing tier for --recreate (default: free)
  --poll-timeout <seconds>  Max seconds to wait for each provisioning job (default: 180)
  --dry-run                 Validate all inputs and print planned API steps without network calls
  -h, --help                Show this help text

Environment variables:
  OA_STAGING_ADMIN_TOKEN    Bearer token (oat_...) for https://api.open-artifacts-staging.app/v1
                            with installs:read, installs:write, installs:delete scopes.
  OA_STAGING_ADMIN_SESSION  Admin session cookie value (__Host-oa-admin sid) for
                            https://admin.open-artifacts-staging.app/api/v1.
                            Required by the platform to purge a soft-deleted (deleting)
                            install (requires a sign-in within the last 10 minutes).
  OA_STAGING_QA_HOST        Default value for --host.
  OA_STAGING_QA_OWNER_EMAIL Default value for --owner-email.
  OA_STAGING_API_URL        Default value for --api-url (must still be staging).
  OA_STAGING_ADMIN_URL      Default value for --admin-url (must still be staging).

Examples:
  # Dry-run validation
  scripts/qa/reset-staging-qa.sh --host qa-desktop.open-artifacts-staging.app --dry-run

  # Delete + purge existing staging QA workspace (leaves slug/account ready for fresh signup)
  OA_STAGING_ADMIN_SESSION=... scripts/qa/reset-staging-qa.sh --host qa-desktop.open-artifacts-staging.app

  # Delete + purge + recreate a fresh admin-provisioned staging workspace
  OA_STAGING_ADMIN_SESSION=... scripts/qa/reset-staging-qa.sh \
    --host qa-desktop.open-artifacts-staging.app \
    --recreate --recreate-slug qa-desktop-02 --owner-email qa@example.com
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
  if [[ ! "$email" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]]; then
    die "Invalid --owner-email '${email}'"
  fi
}

require_json_tool() {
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
    suffix="$(node -e 'const c=require("node:crypto"); console.log(c.randomBytes(12).toString("hex"));')"
  elif command -v python3 >/dev/null 2>&1; then
    suffix="$(python3 -c 'import secrets; print(secrets.token_hex(12))')"
  else
    suffix="$(date +%s)$$-${RANDOM}"
  fi
  printf 'qa-reset-%s' "$suffix"
}

build_delete_or_purge_body() {
  local req_id="$1"
  local slug="$2"
  if [[ "$JSON_TOOL" == "node" ]]; then
    node -e 'console.log(JSON.stringify({ requestId: process.argv[1], confirmSlug: process.argv[2] }))' "$req_id" "$slug"
  else
    python3 -c 'import json, sys; print(json.dumps({"requestId": sys.argv[1], "confirmSlug": sys.argv[2]}))' "$req_id" "$slug"
  fi
}

build_create_body() {
  local req_id="$1"
  local slug="$2"
  local email="$3"
  local tier="$4"
  if [[ "$JSON_TOOL" == "node" ]]; then
    node -e 'console.log(JSON.stringify({ requestId: process.argv[1], slug: process.argv[2], ownerEmail: process.argv[3], tier: process.argv[4], auth: { providers: ["google", "email"], domains: [] } }))' "$req_id" "$slug" "$email" "$tier"
  else
    python3 -c 'import json, sys; print(json.dumps({"requestId": sys.argv[1], "slug": sys.argv[2], "ownerEmail": sys.argv[3], "tier": sys.argv[4], "auth": {"providers": ["google", "email"], "domains": []}}))' "$req_id" "$slug" "$email" "$tier"
  fi
}

json_get() {
  local json="$1"
  local expr="$2"
  if [[ "$JSON_TOOL" == "node" ]]; then
    node -e '
      const data = JSON.parse(process.argv[1]);
      const keys = process.argv[2].split(".");
      let cur = data;
      for (const k of keys) {
        if (cur == null || typeof cur !== "object") { cur = ""; break; }
        cur = cur[k];
      }
      process.stdout.write(cur == null ? "" : String(cur));
    ' "$json" "$expr"
  else
    python3 -c '
import json, sys
data = json.loads(sys.argv[1])
cur = data
for k in sys.argv[2].split("."):
    if not isinstance(cur, dict) or k not in cur:
        cur = ""
        break
    cur = cur[k]
sys.stdout.write("" if cur is None else str(cur))
' "$json" "$expr"
  fi
}

find_live_install_from_list() {
  local json="$1"
  local slug="$2"
  local host="$3"
  if [[ "$JSON_TOOL" == "node" ]]; then
    node -e '
      const data = JSON.parse(process.argv[1]);
      const slug = process.argv[2];
      const host = process.argv[3];
      const items = Array.isArray(data.items) ? data.items : [];
      const match = items.find(
        (it) => it && it.slug === slug && it.appHost === host && it.state !== "deleted"
      );
      if (match) {
        process.stdout.write([match.id, match.state, match.activeJobId ?? ""].join("\t"));
      }
    ' "$json" "$slug" "$host"
  else
    python3 -c '
import json, sys
data = json.loads(sys.argv[1])
slug, host = sys.argv[2], sys.argv[3]
for it in data.get("items") or []:
    if isinstance(it, dict) and it.get("slug") == slug and it.get("appHost") == host and it.get("state") != "deleted":
        sys.stdout.write(f"{it.get(\"id\", \"\")}\t{it.get(\"state\", \"\")}\t{it.get(\"activeJobId\") or \"\"}")
        break
' "$json" "$slug" "$host"
  fi
}

scrub_secrets() {
  local text="$1"
  if [[ -n "${OA_STAGING_ADMIN_TOKEN:-}" ]]; then
    text="${text//"${OA_STAGING_ADMIN_TOKEN}"/<redacted-token>}"
  fi
  if [[ -n "${OA_STAGING_ADMIN_SESSION:-}" ]]; then
    text="${text//"${OA_STAGING_ADMIN_SESSION}"/<redacted-session>}"
  fi
  printf '%s' "$text"
}

# Executes an HTTP request against the staging control plane, passing auth
# headers ONLY through curl --config - on stdin (never on argv).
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
    --silent
    --show-error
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
  if ! raw="$(printf '%s' "$cfg" | curl "${curl_args[@]}" "$url" 2>&1)"; then
    die "HTTP ${method} ${url} failed: $(scrub_secrets "$raw")"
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
      die "Failed polling ${label} job ${job_id} (HTTP ${HTTP_STATUS}): $(scrub_secrets "$HTTP_BODY")"
    fi
    local status
    status="$(json_get "$HTTP_BODY" "status")"
    case "$status" in
      succeeded)
        log "${label} job ${job_id} succeeded"
        return 0
        ;;
      failed)
        local err_code err_msg
        err_code="$(json_get "$HTTP_BODY" "errorCode")"
        err_msg="$(json_get "$HTTP_BODY" "errorMessage")"
        die "${label} job ${job_id} failed (${err_code:-unknown}): $(scrub_secrets "${err_msg:-$HTTP_BODY}")"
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
    die "Auth check GET /me (${mode}) failed with HTTP ${HTTP_STATUS}: $(scrub_secrets "$HTTP_BODY")"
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
  fi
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

# 1. Strict guardrails BEFORE any auth or network operation.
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
  free|pro|team) ;;
  *) die "Invalid --tier '${TIER}': must be free, pro, or team" ;;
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
  log "  2. Lookup live install via GET /installs?q=${SLUG} matching appHost=${HOST}"
  log "  3. If state is ready/suspended: POST /installs/<id>/delete (confirmSlug=${SLUG}) and wait for job"
  log "  4. Purge install: POST ${ADMIN_URL}/api/v1/installs/<id>/purge (for deleting installs) or POST /installs/<id>/purge (for failed installs) and wait for job"
  if [[ "$RECREATE" -eq 1 ]]; then
    log "  5. Check GET /slugs/${TARGET_RECREATE_SLUG} is free"
    log "  6. Recreate via POST /installs (slug=${TARGET_RECREATE_SLUG}, tier=${TIER}, ownerEmail=${OWNER_EMAIL}) and wait for create job"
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
api_request "$PRIMARY_MODE" "GET" "/installs?q=${SLUG}"
if [[ "$HTTP_STATUS" != "200" ]]; then
  die "Failed listing installs (HTTP ${HTTP_STATUS}): $(scrub_secrets "$HTTP_BODY")"
fi

MATCH_LINE="$(find_live_install_from_list "$HTTP_BODY" "$SLUG" "$HOST")"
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
      die "Failed re-reading install ${INSTALL_ID} (HTTP ${HTTP_STATUS}): $(scrub_secrets "$HTTP_BODY")"
    fi
    INSTALL_STATE="$(json_get "$HTTP_BODY" "state")"
  fi

  if [[ "$INSTALL_STATE" == "ready" || "$INSTALL_STATE" == "suspended" ]]; then
    log "Soft-deleting staging install ${INSTALL_ID} (${HOST})..."
    DEL_BODY="$(build_delete_or_purge_body "$(generate_request_id)" "$SLUG")"
    api_request "$PRIMARY_MODE" "POST" "/installs/${INSTALL_ID}/delete" "$DEL_BODY" "$ADMIN_CSRF"
    if [[ "$HTTP_STATUS" != "202" ]]; then
      die "Failed deleting install ${INSTALL_ID} (HTTP ${HTTP_STATUS}): $(scrub_secrets "$HTTP_BODY")"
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
      die "Failed purging failed install ${INSTALL_ID} (HTTP ${HTTP_STATUS}): $(scrub_secrets "$HTTP_BODY")"
    fi
    PURGE_JOB_ID="$(json_get "$HTTP_BODY" "jobId")"
    wait_for_job "$PRIMARY_MODE" "$PURGE_JOB_ID" "purge"
    INSTALL_STATE="deleted"
  elif [[ "$INSTALL_STATE" == "deleting" ]]; then
    if [[ "$HAS_ADMIN" -eq 0 ]]; then
      die "Install ${INSTALL_ID} is now soft-deleted (deleting). Purging a deleting install requires an admin browser session: open ${ADMIN_URL}/installs/${INSTALL_ID} to purge, or re-run with OA_STAGING_ADMIN_SESSION set (signed in within 10 minutes)."
    fi
    if [[ -z "$ADMIN_CSRF" ]]; then
      verify_staging_env "admin"
    fi
    log "Purging soft-deleted staging install ${INSTALL_ID} (${HOST}) via ${ADMIN_URL}..."
    PURGE_BODY="$(build_delete_or_purge_body "$(generate_request_id)" "$SLUG")"
    api_request "admin" "POST" "/installs/${INSTALL_ID}/purge" "$PURGE_BODY" "$ADMIN_CSRF"
    if [[ "$HTTP_STATUS" != "202" ]]; then
      die "Failed purging deleting install ${INSTALL_ID} (HTTP ${HTTP_STATUS}): $(scrub_secrets "$HTTP_BODY")"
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
    die "Slug check failed for '${TARGET_RECREATE_SLUG}' (HTTP ${HTTP_STATUS}): $(scrub_secrets "$HTTP_BODY")"
  fi
  SLUG_STATUS="$(json_get "$HTTP_BODY" "status")"
  if [[ "$SLUG_STATUS" != "free" ]]; then
    die "Slug '${TARGET_RECREATE_SLUG}' is currently '${SLUG_STATUS}' (purged slugs settle for 2 minutes and enter a 30-day cooldown for admin creates). Pass --recreate-slug <fresh-slug> or run self-serve signup at https://signup.open-artifacts-staging.app."
  fi

  log "Creating fresh staging install https://${TARGET_RECREATE_SLUG}${STAGING_SUFFIX}..."
  CREATE_BODY="$(build_create_body "$(generate_request_id)" "$TARGET_RECREATE_SLUG" "$OWNER_EMAIL" "$TIER")"
  api_request "$PRIMARY_MODE" "POST" "/installs" "$CREATE_BODY" "$ADMIN_CSRF"
  if [[ "$HTTP_STATUS" != "202" ]]; then
    die "Failed creating staging install '${TARGET_RECREATE_SLUG}' (HTTP ${HTTP_STATUS}): $(scrub_secrets "$HTTP_BODY")"
  fi
  CREATE_JOB_ID="$(json_get "$HTTP_BODY" "jobId")"
  NEW_INSTALL_ID="$(json_get "$HTTP_BODY" "installId")"
  wait_for_job "$PRIMARY_MODE" "$CREATE_JOB_ID" "create"
  log "Recreated staging QA workspace: https://${TARGET_RECREATE_SLUG}${STAGING_SUFFIX} (installId=${NEW_INSTALL_ID})"
else
  log "Staging QA reset complete for ${HOST}."
fi
