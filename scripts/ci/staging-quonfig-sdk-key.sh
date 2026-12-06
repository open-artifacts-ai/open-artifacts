#!/usr/bin/env bash
# Sets the staging Worker secret QUONFIG_SDK_KEY from $QUONFIG_SDK_KEY (stdin,
# never argv or output). Run from apps/server. Records quonfig=ok|skipped|failed
# in $GITHUB_OUTPUT and exits 0 even on failure, so smoke still runs; the smoke
# job's last step (`outcome` mode) then fails the run on `failed`.
# Usage: staging-quonfig-sdk-key.sh [outcome]
set -euo pipefail
out="${GITHUB_OUTPUT:-/dev/null}"
if [[ "${1:-}" == outcome ]]; then
  if [[ "${QUONFIG_OUTCOME:-}" == failed ]]; then
    echo "QUONFIG_SDK_KEY put failed in the deploy job; smoke ran, failing the run"
    exit 1
  fi
  echo "QUONFIG_SDK_KEY put: ${QUONFIG_OUTCOME:-unknown}"
  exit 0
fi
trimmed="${QUONFIG_SDK_KEY:-}"
trimmed="${trimmed#"${trimmed%%[![:space:]]*}"}"
trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
if [[ -z "$trimmed" ]]; then
  echo "QUONFIG_SDK_KEY is empty; skipping"
  echo "quonfig=skipped" >>"$out"
  exit 0
fi
if printf %s "$trimmed" | env -u QUONFIG_SDK_KEY pnpm exec wrangler secret put QUONFIG_SDK_KEY -c wrangler.staging.jsonc --env staging >/dev/null 2>&1; then
  echo "QUONFIG_SDK_KEY set on the staging Worker"
  echo "quonfig=ok" >>"$out"
else
  echo "::error::QUONFIG_SDK_KEY put failed on the staging Worker; smoke still runs, then the run fails"
  echo "quonfig=failed" >>"$out"
fi
