#!/usr/bin/env bash
# Fast local/cloud gate. CI owns the full workspace test and build matrix,
# authz matrix, and Playwright E2E (mock, real, hosted and spaces).
set -euo pipefail
cd "$(dirname "$0")/.."

run() {
  local step=$1
  shift
  echo "Checking $step"
  "$@" || { echo "check.sh failed: $step" >&2; exit 1; }
}

if [[ ! -x node_modules/.bin/biome || ! -x node_modules/.bin/tsc || ! -x node_modules/.bin/vitest ]]; then
  run install pnpm install --frozen-lockfile
fi
run lint pnpm lint
run unit pnpm exec vitest run scripts/claude-settings.test.ts scripts/verify-loop.test.ts scripts/check-ci.test.ts
run check-no-sleeps pnpm check-no-sleeps
# typecheck includes test:prep (workspace declarations) and server generation.
run typecheck pnpm typecheck
