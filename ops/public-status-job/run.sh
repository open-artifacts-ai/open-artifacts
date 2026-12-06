#!/usr/bin/env bash
# Daily runner for the public Status (tDY13CesmimwWyyf) and Shipped
# (3BXTbgBYex262cSq) Open Artifacts pages (#3975).
#
# Runs a headless Claude Code session with a restricted settings file that
# allows only read-only `gh` on open-artifacts-ai/open-artifacts, `date -u`,
# `check-publish.mjs`, and publishing those two artifacts.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

SETTINGS_FILE="${OA_STATUS_JOB_SETTINGS:-${XDG_CONFIG_HOME:-$HOME/.config}/oa-public-status-job/settings.json}"
PROMPT_FILE="${SCRIPT_DIR}/prompt.md"
LOG_DIR="${OA_STATUS_JOB_LOG_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/oa-public-status-job}"
CLAUDE_BIN="${CLAUDE_BIN:-claude}"

mkdir -p "${LOG_DIR}"
RUN_STAMP="$(date -u '+%Y%m%dT%H%M%SZ')"
LOG_FILE="${LOG_DIR}/run-${RUN_STAMP}.log"

if [[ ! -f "${SETTINGS_FILE}" ]]; then
  echo "ERROR: restricted settings file not found at ${SETTINGS_FILE}" >&2
  echo "Copy ${SCRIPT_DIR}/settings.template.json to ${SETTINGS_FILE} first." >&2
  exit 1
fi

for cmd in "${CLAUDE_BIN}" gh node; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "ERROR: required command not found on PATH: ${cmd}" >&2
    exit 1
  fi
done

cd "${REPO_ROOT}"

echo "[$(date -u '+%Y-%m-%d %H:%M UTC')] Starting public Status/Shipped job" | tee -a "${LOG_FILE}"

if ! "${CLAUDE_BIN}" \
  --print \
  --settings "${SETTINGS_FILE}" \
  --permission-mode dontAsk \
  "$(cat "${PROMPT_FILE}")" >>"${LOG_FILE}" 2>&1; then
  echo "[$(date -u '+%Y-%m-%d %H:%M UTC')] FAILED: see ${LOG_FILE}" >&2
  exit 1
fi

echo "[$(date -u '+%Y-%m-%d %H:%M UTC')] Finished public Status/Shipped job" | tee -a "${LOG_FILE}"
