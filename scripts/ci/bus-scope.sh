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
if git diff --quiet --no-renames "$base" "$sha" -- 'packages/bus-*'; then
  echo 'changed=false'
else
  code=$?
  [[ $code == 1 ]] || exit "$code"
  echo 'changed=true'
fi
