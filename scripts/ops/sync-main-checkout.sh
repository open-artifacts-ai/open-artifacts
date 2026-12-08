#!/usr/bin/env bash
# Safely fast-forwards a shared main checkout to origin/main without a person (#3783).
#
# Safety guarantees:
# - Only fast-forwards when the target checkout is on the target branch (default: main)
#   with a completely clean working tree (no staged, unstaged, or untracked files) and
#   no in-progress git operation.
# - NEVER mutates dirty work, NEVER runs reset or stash, NEVER switches branches.
# - On any refusal or offline/fetch failure, prints ONE clear one-line status message
#   explaining why and exits cleanly (0).
#
# Usage:
#   sync-main-checkout.sh [checkout-dir]
#
# Environment overrides:
#   SYNC_REMOTE         Remote name (default: origin)
#   SYNC_BRANCH         Branch name (default: main)
#   SYNC_FETCH_TIMEOUT  Fetch timeout in seconds when timeout(1) is available (default: 15)

set -uo pipefail

usage() {
  echo "Usage: $(basename "$0") [checkout-dir]" >&2
  exit 2
}

if [ $# -gt 1 ]; then
  usage
fi

if [ $# -eq 1 ]; then
  case "$1" in
    -h|--help)
      echo "Usage: $(basename "$0") [checkout-dir]"
      exit 0
      ;;
    -*)
      usage
      ;;
  esac
fi

repo="${1:-.}"
remote="${SYNC_REMOTE:-origin}"
branch_target="${SYNC_BRANCH:-main}"
fetch_timeout="${SYNC_FETCH_TIMEOUT:-15}"

# Flatten arbitrary git stderr to a single concise reason line.
first_line() {
  printf '%s\n' "$1" | sed -n '/[^[:space:]]/{s/^[[:space:]]*//;s/[[:space:]]*$//;p;q;}'
}

skip() {
  echo "sync-main-checkout: skipped ($repo) — $1"
  exit 0
}

if [ ! -d "$repo" ]; then
  skip "directory does not exist"
fi

if ! is_wt=$(git -C "$repo" rev-parse --is-inside-work-tree 2>/dev/null) || [ "$is_wt" != "true" ]; then
  skip "not a git checkout"
fi

git_dir=$(git -C "$repo" rev-parse --git-dir 2>/dev/null || true)
if [ -n "$git_dir" ]; then
  case "$git_dir" in
    /*) ;;
    *) git_dir="$repo/$git_dir" ;;
  esac
  for marker in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG rebase-merge rebase-apply; do
    if [ -e "$git_dir/$marker" ]; then
      skip "git operation in progress ($marker)"
    fi
  done
fi

current_branch=$(git -C "$repo" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
if [ -z "$current_branch" ]; then
  skip "HEAD is detached, expected $branch_target"
fi

if [ "$current_branch" != "$branch_target" ]; then
  skip "on branch '$current_branch', expected '$branch_target'"
fi

if ! git -C "$repo" rev-parse --verify --quiet HEAD >/dev/null 2>&1; then
  skip "branch '$branch_target' has no commits yet"
fi

check_clean() {
  local status_out count
  if ! status_out=$(git -C "$repo" status --porcelain --untracked-files=normal 2>&1); then
    skip "git status failed ($(first_line "$status_out"))"
  fi
  if [ -n "$status_out" ]; then
    count=$(printf '%s\n' "$status_out" | wc -l | tr -d ' ')
    local noun="paths"
    [ "$count" = "1" ] && noun="path"
    skip "working tree is dirty ($count changed/untracked $noun)"
  fi
}

check_clean

# Fetch remote target branch without interactive prompts and bounded against offline hangs.
fetch_cmd=(git -C "$repo" fetch --quiet "$remote" "$branch_target")
if command -v timeout >/dev/null 2>&1; then
  fetch_cmd=(timeout "$fetch_timeout" "${fetch_cmd[@]}")
elif command -v gtimeout >/dev/null 2>&1; then
  fetch_cmd=(gtimeout "$fetch_timeout" "${fetch_cmd[@]}")
fi

fetch_err=""
fetch_rc=0
fetch_err=$(GIT_TERMINAL_PROMPT=0 "${fetch_cmd[@]}" 2>&1 >/dev/null) || fetch_rc=$?
if [ "$fetch_rc" -ne 0 ]; then
  if [ "$fetch_rc" -eq 124 ]; then
    skip "could not fetch $remote/$branch_target (timed out after ${fetch_timeout}s)"
  fi
  reason=$(first_line "$fetch_err")
  [ -z "$reason" ] && reason="exit $fetch_rc"
  skip "could not fetch $remote/$branch_target ($reason)"
fi

remote_ref="refs/remotes/$remote/$branch_target"
if ! git -C "$repo" rev-parse --verify --quiet "$remote_ref" >/dev/null 2>&1; then
  skip "remote ref $remote/$branch_target not found"
fi

counts=$(git -C "$repo" rev-list --left-right --count "HEAD...$remote_ref" 2>/dev/null || true)
read -r ahead behind <<<"$counts"
if [ -z "${ahead:-}" ] || [ -z "${behind:-}" ]; then
  skip "could not compare HEAD with $remote/$branch_target"
fi

before_sha=$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo "unknown")

if [ "$ahead" -eq 0 ] && [ "$behind" -eq 0 ]; then
  echo "sync-main-checkout: up to date ($repo on $branch_target at $before_sha)"
  exit 0
fi

if [ "$ahead" -gt 0 ] && [ "$behind" -eq 0 ]; then
  noun="commits"
  [ "$ahead" -eq 1 ] && noun="commit"
  skip "$branch_target is ahead of $remote/$branch_target by $ahead $noun"
fi

if [ "$ahead" -gt 0 ] && [ "$behind" -gt 0 ]; then
  skip "$branch_target diverged from $remote/$branch_target ($ahead ahead, $behind behind)"
fi

# Re-check clean working tree right before merging in case something changed during fetch.
check_clean

merge_err=""
merge_rc=0
merge_err=$(git -C "$repo" merge --ff-only --quiet "$remote_ref" 2>&1 >/dev/null) || merge_rc=$?
if [ "$merge_rc" -ne 0 ]; then
  reason=$(first_line "$merge_err")
  [ -z "$reason" ] && reason="exit $merge_rc"
  skip "git merge --ff-only failed ($reason)"
fi

after_sha=$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo "unknown")
noun="commits"
[ "$behind" -eq 1 ] && noun="commit"
echo "sync-main-checkout: fast-forwarded ($repo) $branch_target $before_sha..$after_sha (+$behind $noun)"
exit 0
