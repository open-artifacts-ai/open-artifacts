#!/usr/bin/env bash
# Prints the newest published stable server release tag (vX.Y.Z), or nothing.
# The static landing site reads the newest immutable v*-desktop release only at
# build time, so the desktop release workflow re-runs the landing deploy for
# this tag.
#
#   landing-refresh-tag.sh     list releases with gh (needs GH_TOKEN, GH_REPO)
#   landing-refresh-tag.sh -   read `gh release list --json ...` output from stdin
#   landing-refresh-tag.sh --supports-signing
#       read packages/shared/src/desktop-release.ts at the tag from stdin; exit 0
#       only if it already declares per-platform signing, so a landing built
#       from that tag labels unsigned previews honestly
set -euo pipefail

if [[ "${1:-}" == "--supports-signing" ]]; then
  # Read all input so an upstream gh never dies of SIGPIPE under pipefail.
  src=$(cat)
  grep 'oa-desktop-signing' <<<"$src" >/dev/null &&
    grep 'DESKTOP_RELEASE_TAG_RE' <<<"$src" >/dev/null
  exit
fi

if [[ "${1:-}" == "-" ]]; then
  releases=$(cat)
else
  releases=$(gh release list --exclude-drafts --exclude-pre-releases --limit 50 \
    --json tagName,publishedAt,isDraft,isPrerelease)
fi

jq -r '
  map(select(
    (.isDraft // false) == false
    and (.isPrerelease // false) == false
    and (.publishedAt // "") != ""
    and (.tagName | test("\\Av[0-9]+\\.[0-9]+\\.[0-9]+\\z"))
  ))
  | sort_by(.publishedAt)
  | last
  | .tagName // empty
' <<<"$releases"
