#!/usr/bin/env bash
# Release commits normally touch only the changelog and versions. Compare
# against the tag recorded *before* this release, never just HEAD^.
set -euo pipefail
sha=${GITHUB_SHA:?}
[[ $sha =~ ^[0-9a-f]{40}$ && $(git rev-parse HEAD) == "$sha" ]]
previous=$(git show "$sha^1:.release-please-manifest.json" | jq -er '.["."]')
[[ $previous =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
base="refs/tags/v$previous"
git merge-base --is-ancestor "$base" "$sha^1"
# pack-npm also ships LICENSE and bundle.mjs inlines these shared leaves.
inputs=(
  'packages/bus-*' LICENSE
  packages/local-scan
  packages/shared/src/connector-detection.ts
  packages/shared/src/harness-skills.ts
  packages/shared/src/secrets.ts
  packages/shared/src/streams.ts
)
if git diff --quiet --no-renames "$base" "$sha" -- "${inputs[@]}"; then
  echo 'changed=false'
else
  code=$?
  [[ $code == 1 ]] || exit "$code"
  echo 'changed=true'
fi
