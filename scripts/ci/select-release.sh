#!/usr/bin/env bash
# Run from the trusted main checkout, before installing or reading deploy secrets.
set -euo pipefail
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]]
gh release view "$TAG" --repo "$GITHUB_REPOSITORY" --json isDraft --jq .isDraft | grep -qx false
commit=$(git rev-parse --verify "refs/tags/$TAG^{commit}")
git merge-base --is-ancestor "$commit" refs/remotes/origin/main
if [[ "$GITHUB_EVENT_NAME" == push ]]; then
  [[ "$commit" == "$GITHUB_SHA" ]]
fi
git checkout --detach "$commit"
