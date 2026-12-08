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
#   SYNC_FETCH_TIMEOUT  Fetch timeout in seconds (http.lowSpeedTime & timeout/gtimeout; default: 15)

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
case "$fetch_timeout" in
  ''|*[!0-9]*|0) fetch_timeout=15 ;;
esac

# Replace any CR/LF with spaces so every status/refusal output is strictly one line.
one_line() {
  printf '%s' "$1" | tr '\r\n' '  '
}

display_repo=$(one_line "$repo")
display_remote=$(one_line "$remote")
display_branch=$(one_line "$branch_target")

# Flatten arbitrary git stderr to a single concise reason line.
first_line() {
  printf '%s\n' "$1" | tr '\r' '\n' | sed -n '/[^[:space:]]/{s/^[[:space:]]*//;s/[[:space:]]*$//;p;q;}'
}

skip() {
  printf 'sync-main-checkout: skipped (%s) — %s\n' "$display_repo" "$(one_line "$1")"
  exit 0
}

if [ ! -d "$repo" ]; then
  skip "directory does not exist"
fi

if ! is_wt=$(git -C "$repo" rev-parse --is-inside-work-tree 2>/dev/null) || [ "$is_wt" != "true" ]; then
  skip "not a git checkout"
fi

check_no_op() {
  local marker marker_path
  for marker in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG rebase-merge rebase-apply sequencer; do
    if ! marker_path=$(git -C "$repo" rev-parse --git-path "$marker" 2>/dev/null) || [ -z "$marker_path" ]; then
      skip "could not inspect git state ($marker)"
    fi
    case "$marker_path" in
      /*) ;;
      *) marker_path="$repo/$marker_path" ;;
    esac
    if [ -e "$marker_path" ]; then
      skip "git operation in progress ($marker)"
    fi
  done
}

check_branch() {
  local current_branch
  current_branch=$(git -C "$repo" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  if [ -z "$current_branch" ]; then
    skip "HEAD is detached, expected $display_branch"
  fi

  if [ "$current_branch" != "$branch_target" ]; then
    skip "on branch '$(one_line "$current_branch")', expected '$display_branch'"
  fi

  if ! git -C "$repo" rev-parse --verify --quiet HEAD >/dev/null 2>&1; then
    skip "branch '$display_branch' has no commits yet"
  fi
}

check_clean() {
  local status_out count noun
  if ! status_out=$(git -C "$repo" status --porcelain --untracked-files=normal 2>&1); then
    skip "git status failed ($(first_line "$status_out"))"
  fi
  if [ -n "$status_out" ]; then
    count=$(printf '%s\n' "$status_out" | wc -l | tr -d ' ')
    noun="paths"
    [ "$count" = "1" ] && noun="path"
    skip "working tree is dirty ($count changed/untracked $noun)"
  fi
}

check_ready() {
  check_no_op
  check_branch
  check_clean
}

case "$branch_target" in
  -*)
    skip "invalid branch name '$display_branch'"
    ;;
esac

check_ready

# Validate SYNC_REMOTE is a configured remote name (never an option or raw URL).
case "$remote" in
  -*)
    skip "invalid remote name '$display_remote'"
    ;;
esac
if ! git -C "$repo" remote get-url -- "$remote" >/dev/null 2>&1; then
  skip "remote '$display_remote' is not configured"
fi

# Fetch remote target branch without interactive prompts and bounded against offline hangs.
fetch_cmd=(
  git -C "$repo"
  -c http.lowSpeedLimit=1
  -c "http.lowSpeedTime=$fetch_timeout"
  fetch --quiet -- "$remote" "$branch_target"
)
if command -v timeout >/dev/null 2>&1; then
  fetch_cmd=(timeout "$fetch_timeout" "${fetch_cmd[@]}")
elif command -v gtimeout >/dev/null 2>&1; then
  fetch_cmd=(gtimeout "$fetch_timeout" "${fetch_cmd[@]}")
fi

ssh_cmd="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=10}"
fetch_err=""
fetch_rc=0
fetch_err=$(GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="$ssh_cmd" "${fetch_cmd[@]}" 2>&1 >/dev/null) || fetch_rc=$?
if [ "$fetch_rc" -ne 0 ]; then
  if [ "$fetch_rc" -eq 124 ]; then
    skip "could not fetch $display_remote/$display_branch (timed out after ${fetch_timeout}s)"
  fi
  reason=$(first_line "$fetch_err")
  [ -z "$reason" ] && reason="exit $fetch_rc"
  skip "could not fetch $display_remote/$display_branch ($reason)"
fi

remote_ref="refs/remotes/$remote/$branch_target"
if ! git -C "$repo" rev-parse --verify --quiet "$remote_ref" >/dev/null 2>&1; then
  skip "remote ref $display_remote/$display_branch not found"
fi

# Re-check git operation state and branch after fetch before comparing HEAD.
check_no_op
check_branch

counts=$(git -C "$repo" rev-list --left-right --count "HEAD...$remote_ref" 2>/dev/null || true)
read -r ahead behind <<<"$counts"
if [ -z "${ahead:-}" ] || [ -z "${behind:-}" ]; then
  skip "could not compare HEAD with $display_remote/$display_branch"
fi

before_sha=$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo "unknown")

if [ "$ahead" -eq 0 ] && [ "$behind" -eq 0 ]; then
  printf 'sync-main-checkout: up to date (%s on %s at %s)\n' "$display_repo" "$display_branch" "$before_sha"
  exit 0
fi

if [ "$ahead" -gt 0 ] && [ "$behind" -eq 0 ]; then
  noun="commits"
  [ "$ahead" -eq 1 ] && noun="commit"
  skip "$display_branch is ahead of $display_remote/$display_branch by $ahead $noun"
fi

if [ "$ahead" -gt 0 ] && [ "$behind" -gt 0 ]; then
  skip "$display_branch diverged from $display_remote/$display_branch ($ahead ahead, $behind behind)"
fi

# Re-check in-progress git operation state, exact branch, and clean working tree right before merging.
check_ready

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
printf 'sync-main-checkout: fast-forwarded (%s) %s %s..%s (+%s %s)\n' "$display_repo" "$display_branch" "$before_sha" "$after_sha" "$behind" "$noun"
exit 0
