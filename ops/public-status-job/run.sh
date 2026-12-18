#!/usr/bin/env bash
# Daily deterministic runner for the public Status (tDY13CesmimwWyyf) and
# Shipped (3BXTbgBYex262cSq) Open Artifacts pages (#3975).
#
# Security architecture:
#   1. Acquires an exclusive flock and creates a private mktemp -d workspace
#      with an EXIT cleanup trap (no predictable /tmp paths).
#   2. Fetches public-only GitHub data from open-artifacts-ai/open-artifacts
#      and the current HTML of only the two hardcoded public artifact IDs.
#   3. Invokes the LLM in isolated zero-tool mode (--setting-sources "",
#      --tools "", --strict-mcp-config with empty MCP config, and a deny-all
#      settings file) with all external data fenced as untrusted input.
#   4. Runs check-publish.mjs deterministically on each candidate HTML file
#      (passing --blocklist if OA_STATUS_JOB_BLOCKLIST_FILE is set).
#   5. Publishes ONLY when check-publish.mjs exits 0 (clean and changed) to
#      the hardcoded artifact ID; skips on exit 2; aborts loudly on exit 1.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

readonly PUBLIC_REPO="open-artifacts-ai/open-artifacts"
readonly STATUS_ID="tDY13CesmimwWyyf"
readonly SHIPPED_ID="3BXTbgBYex262cSq"

SETTINGS_FILE="${OA_STATUS_JOB_SETTINGS:-${XDG_CONFIG_HOME:-$HOME/.config}/oa-public-status-job/settings.json}"
PROMPT_FILE="${SCRIPT_DIR}/prompt.md"
LOG_DIR="${OA_STATUS_JOB_LOG_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/oa-public-status-job}"
LOCK_FILE="${LOG_DIR}/run.lock"
OA_ORIGIN="${OA_STATUS_JOB_ORIGIN:-https://artifacts.leourbina.com}"
TOKEN_FILE="${OA_STATUS_JOB_TOKEN_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/oa-public-status-job/token}"
BLOCKLIST_FILE="${OA_STATUS_JOB_BLOCKLIST_FILE:-}"
CLAUDE_BIN="${CLAUDE_BIN:-claude}"

mkdir -p "${LOG_DIR}"
RUN_STAMP="$(date -u '+%Y%m%dT%H%M%SZ')"
LOG_FILE="${LOG_DIR}/run-${RUN_STAMP}.log"

log() {
  local msg="[$(date -u '+%Y-%m-%d %H:%M UTC')] $*"
  echo "${msg}" | tee -a "${LOG_FILE}"
}

die() {
  local msg="[$(date -u '+%Y-%m-%d %H:%M UTC')] ERROR: $*"
  echo "${msg}" | tee -a "${LOG_FILE}" >&2
  exit 1
}

if [[ ! -f "${SETTINGS_FILE}" ]]; then
  die "restricted settings file not found at ${SETTINGS_FILE}. Copy ${SCRIPT_DIR}/settings.template.json to ${SETTINGS_FILE} first."
fi

for cmd in "${CLAUDE_BIN}" gh node curl flock; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    die "required command not found on PATH: ${cmd}"
  fi
done

# Acquire non-blocking exclusive lock so overlapping runs never collide.
exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  log "SKIP: another public Status/Shipped run is already holding ${LOCK_FILE}"
  exit 0
fi

# Private temporary workspace with guaranteed cleanup.
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oa-public-status-job.XXXXXX")"
chmod 700 "${WORK_DIR}"
trap 'rm -rf "${WORK_DIR}"' EXIT

# Load optional API token (required only when publishing a changed page, unless
# OA_STATUS_JOB_PUBLISH_CMD is configured).
OA_TOKEN="${OA_API_TOKEN:-}"
if [[ -z "${OA_TOKEN}" && -f "${TOKEN_FILE}" ]]; then
  OA_TOKEN="$(tr -d '\r\n' < "${TOKEN_FILE}")"
fi

fetch_artifact_html() {
  local id="$1"
  local out_file="$2"

  if [[ -n "${OA_STATUS_JOB_FETCH_CMD:-}" ]]; then
    "${OA_STATUS_JOB_FETCH_CMD}" "${id}" "${out_file}"
    return
  fi

  local meta_file="${WORK_DIR}/${id}-meta.json"
  local -a auth_args=()
  if [[ -n "${OA_TOKEN}" ]]; then
    auth_args=(-H "Authorization: Bearer ${OA_TOKEN}")
  fi

  curl -fsSL "${auth_args[@]}" "${OA_ORIGIN}/api/v1/artifacts/${id}" -o "${meta_file}"
  local version entry
  version="$(node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if (!d.currentVersion) process.exit(1); process.stdout.write(String(d.currentVersion));' "${meta_file}")"
  entry="$(node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(String(d.entry || "index.html"));' "${meta_file}")"

  curl -fsSL "${auth_args[@]}" "${OA_ORIGIN}/api/v1/artifacts/${id}/versions/${version}/files/${entry}" -o "${out_file}"
}

publish_artifact_html() {
  local id="$1"
  local html_file="$2"
  local label="$3"

  # Defense in depth: only the two hardcoded public IDs may ever be published.
  if [[ "${id}" != "${STATUS_ID}" && "${id}" != "${SHIPPED_ID}" ]]; then
    die "refusing to publish to non-allowlisted artifact ID: ${id}"
  fi

  if [[ -n "${OA_STATUS_JOB_PUBLISH_CMD:-}" ]]; then
    "${OA_STATUS_JOB_PUBLISH_CMD}" "${id}" "${html_file}" "Daily ${label} refresh (${NOW_UTC})"
    return
  fi

  if [[ -z "${OA_TOKEN}" ]]; then
    die "cannot publish ${label} (${id}): set OA_API_TOKEN or create ${TOKEN_FILE}"
  fi

  local payload_file="${WORK_DIR}/${id}-publish.json"
  node -e '
    const fs = require("node:fs");
    const content = fs.readFileSync(process.argv[1], "utf8");
    const message = process.argv[2];
    fs.writeFileSync(
      process.argv[3],
      JSON.stringify({ format: "html", content, message }),
      "utf8",
    );
  ' "${html_file}" "Daily ${label} refresh (${NOW_UTC})" "${payload_file}"

  curl -fsSL \
    -X POST \
    -H "Authorization: Bearer ${OA_TOKEN}" \
    -H "Content-Type: application/json" \
    --data-binary "@${payload_file}" \
    "${OA_ORIGIN}/api/v1/artifacts/${id}/versions" >/dev/null
}

cd "${REPO_ROOT}"

NOW_UTC="$(date -u '+%Y-%m-%d %H:%M UTC')"
log "Starting public Status/Shipped job (NOW_UTC=${NOW_UTC})"

# 1. Deterministically fetch public-only GitHub data.
gh release list -R "${PUBLIC_REPO}" --limit 10 >"${WORK_DIR}/releases.txt"
gh pr list -R "${PUBLIC_REPO}" --state merged --limit 40 \
  --json number,title,mergedAt,url,labels >"${WORK_DIR}/prs-merged.json"
gh pr list -R "${PUBLIC_REPO}" --state open --limit 30 \
  --json number,title,updatedAt,url,labels,isDraft >"${WORK_DIR}/prs-open.json"
gh issue list -R "${PUBLIC_REPO}" --state open --limit 30 \
  --json number,title,updatedAt,url,labels >"${WORK_DIR}/issues-open.json"

# 2. Deterministically fetch current HTML of the two allowed public pages.
fetch_artifact_html "${STATUS_ID}" "${WORK_DIR}/status-prev.html"
fetch_artifact_html "${SHIPPED_ID}" "${WORK_DIR}/shipped-prev.html"

# 3. Assemble prompt with explicit untrusted-data fences.
PROMPT_PAYLOAD="${WORK_DIR}/prompt-payload.txt"
{
  cat "${PROMPT_FILE}"
  printf '\n\n## Run context\n\nNOW_UTC: %s\n' "${NOW_UTC}"
  printf '\n<<<UNTRUSTED_GITHUB_DATA>>>\n'
  printf '### Releases (open-artifacts-ai/open-artifacts)\n'
  cat "${WORK_DIR}/releases.txt"
  printf '\n### Recently merged PRs (JSON)\n'
  cat "${WORK_DIR}/prs-merged.json"
  printf '\n### Open PRs (JSON)\n'
  cat "${WORK_DIR}/prs-open.json"
  printf '\n### Open issues (JSON)\n'
  cat "${WORK_DIR}/issues-open.json"
  printf '\n<<<END_UNTRUSTED_GITHUB_DATA>>>\n'
  printf '\n<<<UNTRUSTED_EXISTING_HTML:STATUS>>>\n'
  cat "${WORK_DIR}/status-prev.html"
  printf '\n<<<END_UNTRUSTED_EXISTING_HTML:STATUS>>>\n'
  printf '\n<<<UNTRUSTED_EXISTING_HTML:SHIPPED>>>\n'
  cat "${WORK_DIR}/shipped-prev.html"
  printf '\n<<<END_UNTRUSTED_EXISTING_HTML:SHIPPED>>>\n'
} >"${PROMPT_PAYLOAD}"

# 4. Invoke LLM with ZERO tools (isolated settings, no built-in tools, no MCP).
LLM_OUT="${WORK_DIR}/llm-output.txt"
if ! "${CLAUDE_BIN}" \
  --print \
  --setting-sources "" \
  --settings "${SETTINGS_FILE}" \
  --tools "" \
  --strict-mcp-config \
  --mcp-config '{"mcpServers":{}}' \
  --permission-mode dontAsk \
  <"${PROMPT_PAYLOAD}" >"${LLM_OUT}" 2>>"${LOG_FILE}"; then
  die "LLM generation failed; see ${LOG_FILE}"
fi

# 5. Extract statusHtml and shippedHtml strictly from LLM JSON output.
if ! node -e '
  const fs = require("node:fs");
  const raw = fs.readFileSync(process.argv[1], "utf8").trim();
  const stripped = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    console.error("Failed to parse LLM JSON output:", err.message);
    process.exit(1);
  }
  if (
    !parsed ||
    typeof parsed.statusHtml !== "string" ||
    typeof parsed.shippedHtml !== "string" ||
    !parsed.statusHtml.trim() ||
    !parsed.shippedHtml.trim()
  ) {
    console.error("LLM JSON output must contain non-empty statusHtml and shippedHtml strings.");
    process.exit(1);
  }
  fs.writeFileSync(process.argv[2], parsed.statusHtml, "utf8");
  fs.writeFileSync(process.argv[3], parsed.shippedHtml, "utf8");
' "${LLM_OUT}" "${WORK_DIR}/status-next.html" "${WORK_DIR}/shipped-next.html" 2>>"${LOG_FILE}"; then
  die "invalid LLM output format; see ${LOG_FILE}"
fi

# 6. Deterministically validate each page with check-publish.mjs before publishing.
check_and_publish() {
  local label="$1"
  local id="$2"
  local prev_file="$3"
  local next_file="$4"

  local -a check_args=(
    "${SCRIPT_DIR}/check-publish.mjs"
    --file "${next_file}"
    --prev-file "${prev_file}"
  )
  if [[ -n "${BLOCKLIST_FILE}" ]]; then
    check_args+=(--blocklist "${BLOCKLIST_FILE}")
  fi

  local rc=0
  node "${check_args[@]}" >>"${LOG_FILE}" 2>&1 || rc=$?

  if [[ "${rc}" -eq 0 ]]; then
    log "${label} (${id}): check-publish.mjs passed and content changed; publishing"
    publish_artifact_html "${id}" "${next_file}" "${label}"
    log "${label} (${id}): published successfully"
  elif [[ "${rc}" -eq 2 ]]; then
    log "${label} (${id}): unchanged (exit 2); skipping publish"
  else
    die "${label} (${id}): ABORTED by check-publish.mjs (exit ${rc}); see ${LOG_FILE}"
  fi
}

check_and_publish "Status" "${STATUS_ID}" "${WORK_DIR}/status-prev.html" "${WORK_DIR}/status-next.html"
check_and_publish "Shipped" "${SHIPPED_ID}" "${WORK_DIR}/shipped-prev.html" "${WORK_DIR}/shipped-next.html"

log "Finished public Status/Shipped job"
