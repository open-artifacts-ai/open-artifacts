#!/usr/bin/env bash
# One shard of the CI test suite (#965), chosen by TEST_SHARD:
#   server-1..6  the @oa/server worker suite split 6-ways (server-1 also runs
#                the fast vitest.node.config.ts and vitest.xt.config.ts suites)
#   rest-1       the @oa/dashboard suite alone
#   rest-2       the root scripts suite plus every workspace package other than
#                @oa/server and @oa/dashboard (new packages land here automatically)
#   cpu          the server's wall-clock CPU budgets, alone on their runner
# Together they are `pnpm test` plus `test:cpu`. Pull requests run only the
# packages their diff can affect: pnpm's own `--filter ...[base]` (each changed
# package and its dependents). That graph is complete because every
# cross-package import is declared (scripts/ci/workspace-imports.ts check, in
# the root suite). Every other event (the merge queue, a dispatch), a change
# pnpm can't place (root config, lockfile, workflows, ROOT_PATHS), and any
# error run the whole shard. A missing or unknown shard is an error, never a
# pass.
#   GITHUB_EVENT_NAME, BASE_SHA (the pull request's base), TEST_SHARD.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
shard="${TEST_SHARD:-}"
case "$shard" in
  server-1 | server-2 | server-3 | server-4 | server-5 | server-6 | rest-1 | rest-2 | cpu) ;;
  *)
    echo "TEST_SHARD must be server-1..6, rest-1, rest-2 or cpu (got '$shard')" >&2
    exit 2
    ;;
esac

summary() {
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "$1" >> "$GITHUB_STEP_SUMMARY"; fi
}

run_server_shard() {
  local n="${shard#server-}"
  pnpm run test:prep
  pnpm --filter @oa/server run gen
  pnpm --filter @oa/provisioning-contract build
  pnpm --filter @oa/server exec vitest run --exclude "test/smoke/**" --passWithNoTests --shard="${n}/6"
  if [ "$n" = 1 ]; then
    pnpm --filter @oa/server exec vitest run -c vitest.node.config.ts
    pnpm --filter @oa/server exec vitest run -c vitest.xt.config.ts
    pnpm --filter @oa/server exec vitest run -c vitest.multitenant.config.ts
  fi
}

# The whole shard.
everything() {
  echo "test scope: everything, shard $shard ($1)"
  summary "### test ($shard): everything ($1)"
  case "$shard" in
    server-[1-6])
      run_server_shard
      exit 0
      ;;
    rest-1)
      pnpm run test:prep
      exec pnpm --filter @oa/dashboard test
      ;;
    rest-2)
      pnpm run test:prep
      pnpm exec vitest run
      exec pnpm -r --if-present --filter '!@oa/server' --filter '!@oa/dashboard' test
      ;;
    cpu)
      pnpm run test:prep
      exec pnpm --filter @oa/server test:cpu
      ;;
  esac
}

[ "${GITHUB_EVENT_NAME:-}" = pull_request ] || everything "${GITHUB_EVENT_NAME:-no event}"
[ -n "${BASE_SHA:-}" ] || everything "no base sha"
# Any error is "everything", never "nothing".
if ! scope="$(node --experimental-strip-types --no-warnings "$root/scripts/ci/workspace-imports.ts" scope "$BASE_SHA")"; then
  everything "the scope check failed"
fi
if [ "$scope" != affected ]; then everything "a root config, lockfile, workflow or shared root path changed"; fi
if ! listed="$(pnpm --filter "...[$BASE_SHA]" ls --depth -1 --json)"; then
  everything "pnpm could not list the affected packages"
fi
if ! names="$(node -e 'const a=JSON.parse(require("fs").readFileSync(0,"utf8")||"[]");for(const p of a)console.log(p.name)' <<< "$listed")"; then
  everything "the affected list did not parse"
fi

server=false
dashboard=false
others=0
while IFS= read -r p; do
  [ -n "$p" ] || continue
  if [ "$p" = @oa/server ]; then
    server=true
  elif [ "$p" = @oa/dashboard ]; then
    dashboard=true
  elif [ "$p" = open-artifacts ]; then
    # Root tests already run via `pnpm exec vitest run` in rest-2; running the
    # root package via `pnpm -r test` executes its `test` script, which runs
    # every workspace package unsharded.
    :
  else
    others=$((others + 1))
  fi
done <<< "$names"
echo "test scope: shard $shard, affected package(s) of the diff from $BASE_SHA"
while IFS= read -r p; do [ -z "$p" ] || echo "  $p"; done <<< "$names"

case "$shard" in
  server-[1-6] | cpu)
    if [ "$server" != true ]; then
      echo "@oa/server is not affected: nothing to run in this shard"
      summary "### test ($shard): @oa/server not affected, nothing to run"
      exit 0
    fi
    summary "### test ($shard): @oa/server affected"
    if [ "$shard" = cpu ]; then
      pnpm run test:prep
      pnpm --filter @oa/server test:cpu
    else
      run_server_shard
    fi
    ;;
  rest-1)
    if [ "$dashboard" != true ]; then
      echo "@oa/dashboard is not affected: nothing to run in this shard"
      summary "### test ($shard): @oa/dashboard not affected, nothing to run"
      exit 0
    fi
    summary "### test (rest-1): @oa/dashboard affected"
    pnpm run test:prep
    pnpm --filter @oa/dashboard test
    ;;
  rest-2)
    summary "### test (rest-2): the root suite and $others other affected package(s)"
    pnpm run test:prep
    pnpm exec vitest run
    if [ "$others" -gt 0 ]; then
      pnpm -r --if-present --filter "...[$BASE_SHA]" --filter '!@oa/server' --filter '!@oa/dashboard' --filter '!open-artifacts' test
    fi
    ;;
esac
